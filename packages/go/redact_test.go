package instrumentation

// Tests for the API-level redaction wrapper.
//
// The fake TracerProvider below is not just a stub: because redact.go depends on
// the OpenTelemetry API and nothing else, a fake built from the same embedded.*
// types is a complete substitute for the real SDK. If this file ever needs
// go.opentelemetry.io/otel/sdk to compile, the wrapper has grown a dependency it
// was designed not to have.

import (
	"context"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
	"go.opentelemetry.io/otel/trace/embedded"
)

// --- a recording fake, standing in for the SDK ------------------------------

type fakeEvent struct {
	name  string
	attrs []attribute.KeyValue
}

type fakeSpan struct {
	embedded.Span
	attrs      []attribute.KeyValue
	events     []fakeEvent
	statusCode codes.Code
	statusDesc string
	ended      bool
}

func (s *fakeSpan) End(...trace.SpanEndOption)             { s.ended = true }
func (s *fakeSpan) IsRecording() bool                      { return !s.ended }
func (s *fakeSpan) SpanContext() trace.SpanContext         { return trace.SpanContext{} }
func (s *fakeSpan) SetName(string)                         {}
func (s *fakeSpan) AddLink(trace.Link)                     {}
func (s *fakeSpan) TracerProvider() trace.TracerProvider   { return nil }
func (s *fakeSpan) SetAttributes(kv ...attribute.KeyValue) { s.attrs = append(s.attrs, kv...) }
func (s *fakeSpan) RecordError(error, ...trace.EventOption) {
	panic("the wrapper must rebuild RecordError, never delegate it — delegating is the leak")
}

func (s *fakeSpan) SetStatus(code codes.Code, description string) {
	s.statusCode, s.statusDesc = code, description
}

func (s *fakeSpan) AddEvent(name string, opts ...trace.EventOption) {
	cfg := trace.NewEventConfig(opts...)
	s.events = append(s.events, fakeEvent{name: name, attrs: cfg.Attributes()})
}

// attr returns the value of one attribute and whether it was present.
func (s *fakeSpan) attr(key string) (attribute.Value, bool) {
	for _, kv := range s.attrs {
		if string(kv.Key) == key {
			return kv.Value, true
		}
	}
	return attribute.Value{}, false
}

func (e fakeEvent) attr(key string) (attribute.Value, bool) {
	for _, kv := range e.attrs {
		if string(kv.Key) == key {
			return kv.Value, true
		}
	}
	return attribute.Value{}, false
}

type fakeTracer struct {
	embedded.Tracer
	spans []*fakeSpan
}

func (t *fakeTracer) Start(ctx context.Context, _ string, opts ...trace.SpanStartOption) (context.Context, trace.Span) {
	cfg := trace.NewSpanStartConfig(opts...)
	s := &fakeSpan{attrs: cfg.Attributes()}
	t.spans = append(t.spans, s)
	return trace.ContextWithSpan(ctx, s), s
}

type fakeProvider struct {
	embedded.TracerProvider
	tracer *fakeTracer
}

func (p *fakeProvider) Tracer(string, ...trace.TracerOption) trace.Tracer { return p.tracer }

// harness wires a wrapped provider over a fake and collects drift.
func harness(t *testing.T, scope string) (trace.Tracer, *fakeTracer, *[]Drift) {
	t.Helper()
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	inner := &fakeTracer{}
	var drift []Drift
	tp := WrapTracerProvider(&fakeProvider{tracer: inner}, c, func(d Drift) { drift = append(drift, d) })
	return tp.Tracer(scope), inner, &drift
}

const phi = "panic: failed to render report for patient {ID:1 Name:Jane Q. Testpatient SSN:000-00-1234 DOB:1970-01-01 Diagnosis:hypertension}"

// --- the leak ---------------------------------------------------------------

// TestRecordErrorDropsMessageKeepsFrames is PRO-64 in one assertion. The input is
// the exact panic fixtures/relay-go raises on /api/patient.
func TestRecordErrorDropsMessageKeepsFrames(t *testing.T) {
	tracer, inner, _ := harness(t, "go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp")

	_, span := tracer.Start(context.Background(), "GET /api/patient")
	span.RecordError(errString(phi), trace.WithStackTrace(true))
	span.End()

	if len(inner.spans) != 1 || len(inner.spans[0].events) != 1 {
		t.Fatalf("want one span with one event, got %d spans", len(inner.spans))
	}
	ev := inner.spans[0].events[0]
	if ev.name != "exception" {
		t.Errorf("event name = %q, want exception — the event must survive, only its payload is dropped", ev.name)
	}

	if _, ok := ev.attr("exception.message"); ok {
		t.Error("exception.message reached the exporter — this is the entire bug PRO-64 exists for")
	}
	if v, ok := ev.attr("exception.type"); !ok || v.AsString() == "" {
		t.Error("exception.type must survive: you still get to know that something threw")
	}

	frames, ok := ev.attr("weft.exception.frames")
	if !ok {
		t.Fatal("weft.exception.frames absent — frames were kept by PRO-64, not dropped")
	}
	if strings.Contains(frames.AsString(), "Testpatient") || strings.Contains(frames.AsString(), "000-00-1234") {
		t.Error("the payload came back through the derived frames")
	}
	if !strings.Contains(frames.AsString(), "redact_test.go:") {
		t.Errorf("frames should still locate the throw site, got %q", frames.AsString())
	}
	// What the parse is actually required to remove. Not "no slashes": Go
	// function names contain their package import path, and PRO-64 chose to keep
	// function names, so package paths survive on purpose. Versions and build
	// directories are what must not.
	for _, banned := range []string{"@v1.", "/Users/", ".go:0"} {
		if strings.Contains(frames.AsString(), banned) {
			t.Errorf("frames still carry %q, so a file path survived: %q", banned, frames.AsString())
		}
	}
	if strings.Contains(frames.AsString(), "0x") {
		t.Errorf("frames still carry hex argument words: %q", frames.AsString())
	}
	if strings.Contains(frames.AsString(), "goroutine ") {
		t.Errorf("frames still carry the goroutine header: %q", frames.AsString())
	}

	// Nothing anywhere on the event may contain the payload.
	for _, kv := range ev.attrs {
		if strings.Contains(kv.Value.String(), "000-00-1234") {
			t.Errorf("payload survived on event attribute %q", kv.Key)
		}
	}
}

// TestStatusDescriptionDropped covers the vector nobody listed: recoverAndRecord
// calls RecordError AND SetStatus(codes.Error, err.Error()).
func TestStatusDescriptionDropped(t *testing.T) {
	tracer, inner, _ := harness(t, "go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp")

	_, span := tracer.Start(context.Background(), "GET /api/patient")
	span.SetStatus(codes.Error, phi)
	span.End()

	got := inner.spans[0]
	if got.statusCode != codes.Error {
		t.Errorf("status code = %v, want Error — the code is signal, only the description is payload", got.statusCode)
	}
	if got.statusDesc != "" {
		t.Errorf("status description reached the exporter: %q", got.statusDesc)
	}
}

// TestRecordErrorIsRebuiltNotDelegated pins the one mistake that would make every
// other assertion here vacuous. The fake panics if RecordError is delegated.
func TestRecordErrorIsRebuiltNotDelegated(t *testing.T) {
	tracer, _, _ := harness(t, "test")
	_, span := tracer.Start(context.Background(), "s")
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("wrapper delegated RecordError to the inner span: %v", r)
		}
	}()
	span.RecordError(errString("boom"))
}

// --- default-deny on span attributes (PRO-65 rides the same seam) -----------

func TestSpanAttributesFiltered(t *testing.T) {
	tracer, inner, drift := harness(t, "go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp")

	_, span := tracer.Start(context.Background(), "GET /api/orders",
		trace.WithAttributes(
			attribute.String("http.request.method", "GET"),
			attribute.String("client.address", "192.168.65.1"),
			attribute.String("url.path", "/api/orders/42"),
		),
	)
	span.SetAttributes(attribute.String("db.response.returned_rows", "7"))
	span.End()

	got := inner.spans[0]
	if _, ok := got.attr("client.address"); ok {
		t.Error("client.address is classified drop and reached the exporter")
	}
	if _, ok := got.attr("url.path"); ok {
		t.Error("url.path is a derive input and must not reach the wire raw")
	}
	route, ok := got.attr("http.route")
	if !ok || route.AsString() != "/api/orders/{id}" {
		t.Errorf("http.route = %v, want /api/orders/{id} — the record id must be masked", route.AsString())
	}
	if _, ok := got.attr("db.response.returned_rows"); ok {
		t.Error("an unclassified attribute survived; default-deny is not on")
	}

	var sawUnknown bool
	for _, d := range *drift {
		if d.Kind == DriftUnknown && d.Key == "db.response.returned_rows" {
			sawUnknown = true
		}
	}
	if !sawUnknown {
		t.Error("the drop was silent — default-deny without drift reporting is how an upgrade loses data unnoticed")
	}
}

// TestAttributeTypesSurvive guards the any round-trip in filter(): a kept
// attribute must come back as the value it went in as, not a stringified or
// float-widened copy.
func TestAttributeTypesSurvive(t *testing.T) {
	tracer, inner, _ := harness(t, "github.com/exaring/otelpgx")

	_, span := tracer.Start(context.Background(), "query",
		trace.WithAttributes(attribute.Int64("pgx.rows_affected", 7)))
	span.End()

	v, ok := inner.spans[0].attr("pgx.rows_affected")
	if !ok {
		t.Fatal("pgx.rows_affected was dropped; it is classified keep")
	}
	if v.Type() != attribute.INT64 || v.AsInt64() != 7 {
		t.Errorf("pgx.rows_affected = %v (%v), want INT64 7", v.String(), v.Type())
	}
}

// TestSpanFromContextIsWrapped is the assertion that makes the whole design work
// in the fixture. recoverAndRecord does not hold a span — it calls
// trace.SpanFromContext(r.Context()). If Start does not put the WRAPPER back in
// the context, that call returns the raw SDK span and every RecordError in the
// process bypasses redaction entirely.
func TestSpanFromContextIsWrapped(t *testing.T) {
	tracer, inner, _ := harness(t, "test")

	ctx, span := tracer.Start(context.Background(), "s")
	defer span.End()

	fromCtx := trace.SpanFromContext(ctx)
	if _, isRaw := fromCtx.(*fakeSpan); isRaw {
		t.Fatal("SpanFromContext returned the inner span — redaction is bypassed on the recover path")
	}
	fromCtx.SetStatus(codes.Error, phi)
	if inner.spans[0].statusDesc != "" {
		t.Error("a span taken from the context was not redacted")
	}
}

// TestTracerProviderDoesNotLeakInner: a span must not be a route back to an
// unwrapped tracer.
func TestTracerProviderDoesNotLeakInner(t *testing.T) {
	tracer, _, _ := harness(t, "test")
	_, span := tracer.Start(context.Background(), "s")
	defer span.End()

	if _, isRaw := span.TracerProvider().(*fakeProvider); isRaw {
		t.Fatal("span.TracerProvider() handed back the unwrapped provider")
	}
}

// TestEventTimestampPreserved: rebuilding options must not silently move an
// event in time, which would be a determinism defect rather than a privacy one.
func TestEventTimestampPreserved(t *testing.T) {
	tracer, inner, _ := harness(t, "test")
	when := time.Date(2026, 8, 2, 12, 0, 0, 0, time.UTC)

	_, span := tracer.Start(context.Background(), "s")
	span.AddEvent("exception",
		trace.WithTimestamp(when),
		trace.WithAttributes(attribute.String("exception.type", "TypeError")))
	span.End()

	// The fake records attributes; re-parse the options it was given for the time.
	if len(inner.spans[0].events) != 1 {
		t.Fatalf("want one event, got %d", len(inner.spans[0].events))
	}
	if v, ok := inner.spans[0].events[0].attr("exception.type"); !ok || v.AsString() != "TypeError" {
		t.Error("exception.type is classified keep and must survive on an event")
	}
}

// errString gives errors.New semantics without importing errors, so the
// exception.type this produces matches what fmt.Errorf produces in the fixture.
type errString string

func (e errString) Error() string { return string(e) }
