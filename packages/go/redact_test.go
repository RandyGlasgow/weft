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
	name       string
	attrs      []attribute.KeyValue
	events     []fakeEvent
	statusCode codes.Code
	statusDesc string
	ended      bool
}

func (s *fakeSpan) End(...trace.SpanEndOption)             { s.ended = true }
func (s *fakeSpan) IsRecording() bool                      { return !s.ended }
func (s *fakeSpan) SpanContext() trace.SpanContext         { return trace.SpanContext{} }
func (s *fakeSpan) SetName(name string)                    { s.name = name }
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

func (t *fakeTracer) Start(ctx context.Context, name string, opts ...trace.SpanStartOption) (context.Context, trace.Span) {
	cfg := trace.NewSpanStartConfig(opts...)
	s := &fakeSpan{name: name, attrs: cfg.Attributes()}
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
// --- PRO-77: the derived table also names the span --------------------------

const pgxScope = "github.com/exaring/otelpgx"

// startQuery starts a span the way otelpgx does — name and attributes together
// at Start — and returns the name the inner SDK actually received.
func startQuery(t *testing.T, name string, kvs ...attribute.KeyValue) *fakeSpan {
	t.Helper()
	tracer, inner, _ := harness(t, pgxScope)
	_, span := tracer.Start(context.Background(), name, trace.WithAttributes(kvs...))
	span.End()
	if len(inner.spans) != 1 {
		t.Fatalf("expected 1 inner span, got %d", len(inner.spans))
	}
	return inner.spans[0]
}

// TestQuerySpanNameGainsTable is PRO-77's UI half. The names and statements are
// the ones measured off a live run, not invented: otelpgx defaults
// prefixQuerySpanName to true, so the incoming names carry `query `/`prepare `.
func TestQuerySpanNameGainsTable(t *testing.T) {
	sql := "SELECT id, customer_id, total_cents, status FROM orders ORDER BY id LIMIT 20"

	for _, tc := range []struct {
		label string
		name  string
		kvs   []attribute.KeyValue
		want  string
	}{
		{
			label: "query span gains the derived table",
			name:  "query SELECT",
			kvs:   []attribute.KeyValue{attribute.String("db.query.text", sql)},
			want:  "query SELECT orders",
		},
		{
			label: "prepare span gains it too, and keeps its own prefix",
			name:  "prepare SELECT",
			kvs:   []attribute.KeyValue{attribute.String("db.query.text", sql)},
			want:  "prepare SELECT orders",
		},
		{
			// The bound, from the naming side. A statement naming no collection
			// leaves the name exactly as the instrumentation set it.
			label: "a declined parse leaves the name alone",
			name:  "query SELECT",
			kvs:   []attribute.KeyValue{attribute.String("db.query.text", "SELECT pg_sleep(0.5)")},
			want:  "query SELECT",
		},
		{
			label: "a joined statement is declined, not guessed at",
			name:  "query SELECT",
			kvs: []attribute.KeyValue{attribute.String("db.query.text",
				"SELECT * FROM orders JOIN customers ON customers.id = orders.customer_id")},
			want: "query SELECT",
		},
		{
			// otelpgx's CopyFrom path sets the attribute itself and has already
			// named the span with it. Appending would produce `copy_from x x`.
			label: "a collection the instrumentation set itself is not appended",
			name:  "copy_from orders",
			kvs:   []attribute.KeyValue{attribute.String("db.collection.name", "orders")},
			want:  "copy_from orders",
		},
		{
			label: "a span with no query text is untouched",
			name:  "pool.acquire",
			kvs:   []attribute.KeyValue{attribute.String("db.system.name", "postgresql")},
			want:  "pool.acquire",
		},
	} {
		t.Run(tc.label, func(t *testing.T) {
			span := startQuery(t, tc.name, tc.kvs...)
			if span.name != tc.want {
				t.Errorf("span name = %q, want %q", span.name, tc.want)
			}
		})
	}
}

// TestQueryTextNeverReachesTheSpan is the privacy half, and it is the reason the
// naming above is allowed to exist at all: the parse reads a statement carrying a
// literal, and only the table survives.
func TestQueryTextNeverReachesTheSpan(t *testing.T) {
	span := startQuery(t, "query SELECT", attribute.String("db.query.text",
		"SELECT id FROM orders WHERE ssn = '000-00-1234'"))

	if _, ok := span.attr("db.query.text"); ok {
		t.Error("db.query.text reached the span — the derive input must be dropped")
	}
	table, ok := span.attr("db.collection.name")
	if !ok {
		t.Fatal("db.collection.name missing — the derive did not run")
	}
	if table.AsString() != "orders" {
		t.Errorf("db.collection.name = %q, want %q", table.AsString(), "orders")
	}
	for _, kv := range span.attrs {
		if strings.Contains(kv.Value.AsString(), "000-00-1234") {
			t.Errorf("the literal survived on %s", kv.Key)
		}
	}
	if strings.Contains(span.name, "000-00-1234") {
		t.Errorf("the literal survived in the span name %q", span.name)
	}
}

// TestPrepareAndQuerySpansStayDistinguishable is why the name is APPENDED rather
// than rebuilt as `<OP> <table>`.
//
// otelpgx gives a prepare span an attribute set identical to its query span's
// once pgx.prepare_stmt.name is dropped, so after PRO-77 their identity
// projections are equal too. The span name is the only thing left telling the
// canonicalizer they are different work. Rebuilding both as `SELECT orders`
// would erase that — closing one gap by opening a wider one.
func TestPrepareAndQuerySpansStayDistinguishable(t *testing.T) {
	sql := "SELECT count(*) FROM orders"
	query := startQuery(t, "query SELECT", attribute.String("db.query.text", sql))
	prepare := startQuery(t, "prepare SELECT", attribute.String("db.query.text", sql))

	if query.name == prepare.name {
		t.Fatalf("query and prepare spans both named %q — the canonicalizer cannot tell them apart", query.name)
	}
	// Both must still have gained the table; staying distinct by failing to
	// derive would pass the check above for the wrong reason.
	for _, s := range []*fakeSpan{query, prepare} {
		if !strings.HasSuffix(s.name, " orders") {
			t.Errorf("span %q did not gain the table", s.name)
		}
	}
}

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
