package instrumentation

// Contract enforcement for Go, applied by wrapping the trace API rather than by
// registering a SpanProcessor.
//
// # Why this is not a SpanProcessor
//
// PRO-64 and PRO-65 were both written expecting "a one-line SpanProcessor
// registration". That is not available in Go, and the reason is worth writing
// down because the mistake is easy to repeat:
//
//   - OnStart receives a ReadWriteSpan, but it runs before anything has been
//     recorded — there is no exception event yet — and trace.Span exposes no API
//     for removing an event that arrives later.
//   - OnEnd receives a ReadOnlySpan. sdk/trace/span.go builds ONE `snap :=
//     s.snapshot()` and hands the same value to every processor; its fields are
//     unexported, Events() returns s.events.copy(), and mutating what you get
//     back changes nothing that will be exported.
//   - Wrapping the exporter does not work either: ReadOnlySpan carries an
//     unexported private() method, so it cannot be implemented outside
//     go.opentelemetry.io/otel/sdk/trace and there is no way to hand the
//     exporter a substituted span.
//
// So the last point at which a Go process can still change what a span says is
// before the SDK records it — which means the API layer. embedded.Span,
// embedded.Tracer and embedded.TracerProvider exist precisely so the API can be
// implemented from outside, and that is the seam used here.
//
// This is a genuine asymmetry with packages/browser, where JS's ReadableSpan is
// a structural interface with no such guard and the same job is done by wrapping
// the exporter. One contract, two seams. See ADR-0005.
//
// # What it costs
//
// Everything a span says passes through here, so a bug in this file is a bug in
// every span. The compensating property is that it depends on the OpenTelemetry
// *API* only — no SDK import — so it composes with any TracerProvider, including
// a noop one in tests.

import (
	"context"
	"fmt"
	"reflect"
	"runtime"
	"sync"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
	"go.opentelemetry.io/otel/trace/embedded"
)

// exceptionEventName and the three exception attribute keys are spelled out
// rather than imported from semconv, so this package keeps its "light on
// dependencies" promise. They are semantic-convention constants and are as
// stable as anything in OpenTelemetry; contract.json classifies the same
// spellings, and packages/browser/src/attributes.ts makes the same trade.
const (
	exceptionEventName   = "exception"
	attrExceptionType    = "exception.type"
	attrExceptionMessage = "exception.message"
	attrExceptionStack   = "exception.stacktrace"
	stackTraceLimitBytes = 2048 // matches the SDK's own recordStackTrace

	// attrDBCollectionName is the one derive target that also names a span.
	// See nameWithCollection.
	attrDBCollectionName = "db.collection.name"
)

// DriftHandler receives contract drift observed while redacting. Default-deny
// means an unclassified attribute is dropped, and the whole point of reporting
// is that the drop is never silent.
type DriftHandler func(Drift)

// WrapTracerProvider returns a TracerProvider that applies the contract to
// everything passing through it: span attributes at Start and at SetAttributes,
// event attributes at AddEvent and RecordError, link attributes, and the span
// status description.
//
// Pass nil for onDrift to get the default, which reports each distinct
// (kind, key, scope) exactly once per process through otel.Handle. Per-span
// reporting would drown the signal it exists to provide — an unknown attribute
// is a fact about the build, not about one request.
func WrapTracerProvider(inner trace.TracerProvider, c *Contract, onDrift DriftHandler) trace.TracerProvider {
	if onDrift == nil {
		onDrift = newOnceHandler()
	}
	return &redactingProvider{inner: inner, contract: c, onDrift: onDrift}
}

// newOnceHandler reports each distinct drift once and then stays quiet.
func newOnceHandler() DriftHandler {
	var mu sync.Mutex
	seen := map[string]bool{}
	return func(d Drift) {
		key := d.Kind + "|" + d.Key + "|" + d.Scope
		mu.Lock()
		first := !seen[key]
		seen[key] = true
		mu.Unlock()
		if !first {
			return
		}
		otel.Handle(fmt.Errorf("weft contract drift: %s %q (scope %q) %s", d.Kind, d.Key, d.Scope, d.Detail))
	}
}

type redactingProvider struct {
	embedded.TracerProvider
	inner    trace.TracerProvider
	contract *Contract
	onDrift  DriftHandler
}

func (p *redactingProvider) Tracer(name string, opts ...trace.TracerOption) trace.Tracer {
	return &redactingTracer{
		inner:    p.inner.Tracer(name, opts...),
		provider: p,
		scope:    name,
	}
}

type redactingTracer struct {
	embedded.Tracer
	inner    trace.Tracer
	provider *redactingProvider
	// scope is the instrumentation scope name, which is what selects contract
	// overrides — url.full means the page on a @weft/browser span and a request
	// URL everywhere else.
	scope string
}

func (t *redactingTracer) Start(ctx context.Context, name string, opts ...trace.SpanStartOption) (context.Context, trace.Span) {
	cfg := trace.NewSpanStartConfig(opts...)

	in := cfg.Attributes()
	filtered := t.filterAttrs(in)
	name = nameWithCollection(name, in, filtered)

	// Rebuilt rather than appended to: WithAttributes accumulates, so handing
	// the SDK the original options plus a filtered set would ship both.
	rebuilt := []trace.SpanStartOption{
		trace.WithAttributes(filtered...),
		trace.WithSpanKind(cfg.SpanKind()),
	}
	if ts := cfg.Timestamp(); !ts.IsZero() {
		rebuilt = append(rebuilt, trace.WithTimestamp(ts))
	}
	if links := cfg.Links(); len(links) > 0 {
		rebuilt = append(rebuilt, trace.WithLinks(t.filterLinks(links)...))
	}
	if cfg.NewRoot() {
		rebuilt = append(rebuilt, trace.WithNewRoot())
	}

	ctx, inner := t.inner.Start(ctx, name, rebuilt...)
	span := &redactingSpan{inner: inner, tracer: t}
	// inner.Start already put the *inner* span in the returned context. Putting
	// ours back is what makes trace.SpanFromContext return the wrapper — without
	// it, every RecordError reached through the context (which is exactly how
	// recoverAndRecord finds its span) would bypass this file entirely.
	return trace.ContextWithSpan(ctx, span), span
}

// filterAttrs applies the span-attribute half of the contract.
func (t *redactingTracer) filterAttrs(kvs []attribute.KeyValue) []attribute.KeyValue {
	return t.filter(kvs, func(scope string, m map[string]any) Applied {
		return t.provider.contract.ApplySpan(scope, m)
	})
}

// filterEventAttrs applies the contract to one event's attributes. Same table,
// different entry point — see ApplyEvent.
func (t *redactingTracer) filterEventAttrs(kvs []attribute.KeyValue) []attribute.KeyValue {
	return t.filter(kvs, func(scope string, m map[string]any) Applied {
		return t.provider.contract.ApplyEvent(scope, m)
	})
}

func (t *redactingTracer) filter(kvs []attribute.KeyValue, apply func(string, map[string]any) Applied) []attribute.KeyValue {
	if len(kvs) == 0 {
		return nil
	}

	in := make(map[string]any, len(kvs))
	original := make(map[string]attribute.KeyValue, len(kvs))
	for _, kv := range kvs {
		key := string(kv.Key)
		in[key] = kv.Value.AsInterface()
		original[key] = kv
	}

	applied := apply(t.scope, in)
	for _, d := range applied.Drift {
		t.provider.onDrift(d)
	}

	out := make([]attribute.KeyValue, 0, len(applied.Wire))
	for key, value := range applied.Wire {
		// A key that survived unchanged keeps its ORIGINAL KeyValue, so an int64
		// does not come back as a float64 through the any round-trip. Only
		// derived keys — which did not exist on the way in — are reconstructed.
		if kv, ok := original[key]; ok {
			out = append(out, kv)
			continue
		}
		out = append(out, toKeyValue(key, value))
	}
	return out
}

func (t *redactingTracer) filterLinks(links []trace.Link) []trace.Link {
	out := make([]trace.Link, 0, len(links))
	for _, l := range links {
		out = append(out, trace.Link{
			SpanContext: l.SpanContext,
			Attributes:  t.filterAttrs(l.Attributes),
		})
	}
	return out
}

// nameWithCollection appends a DERIVED collection name to a span's name.
//
// PRO-68 decided span naming belongs at the instrumentation layer, and PRO-77
// gave the contract the table to name it with. One parse, two consumers: the
// canonicalizer reads db.collection.name as an identity attribute, and Jaeger
// and every third-party UI read the span name. Both come from the same derive,
// so they cannot disagree.
//
// # Appending rather than rebuilding as `<OP> <table>`
//
// The issue specified `<OP> <table>`, which is also semconv's canonical shape.
// Measured against a live run, that is the wrong move here. otelpgx defaults
// prefixQuerySpanName to true, so the real names are `query SELECT` and
// `prepare SELECT` — 155 and 34 spans respectively — and rebuilding them as
// `SELECT orders` collapses both to one string. Prepare spans already carry an
// identity set byte-identical to a query span's, so their NAME is the only thing
// telling the canonicalizer they are different work; erasing it makes them fully
// indistinguishable, which is strictly worse than the gap this issue set out to
// close. Appending adds information and never overrides what the instrumentation
// chose:
//
//	query SELECT   -> query SELECT orders
//	prepare SELECT -> prepare SELECT orders
//	query SELECT   -> query SELECT          (pg_sleep — the parse declined)
//
// # Why only a name the CONTRACT derived
//
// otelpgx's CopyFrom path sets db.collection.name itself and already names that
// span `copy_from <table>`. Appending there would produce `copy_from x x`. So a
// value present on the way in is left alone: this function only ever reports
// something the span did not already say.
//
// # The ceiling
//
// Start only. otelpgx sets db.query.text at Start on every path that has one —
// query, prepare and batch — so nothing we instrument needs more. Doing it at
// SetAttributes as well would mean carrying the current name as mutable state on
// every span, because the trace API has no getter for it and spans must stay
// safe for concurrent use. That is a real cost on every span in the process for
// a case no instrumentation here exercises, so it is not paid. Instrumentation
// that sets db.query.text after Start gets the attribute and keeps its original
// name.
func nameWithCollection(name string, in, out []attribute.KeyValue) string {
	for _, kv := range in {
		if string(kv.Key) == attrDBCollectionName {
			return name
		}
	}
	for _, kv := range out {
		if string(kv.Key) == attrDBCollectionName {
			if table := kv.Value.AsString(); table != "" {
				return name + " " + table
			}
		}
	}
	return name
}

// toKeyValue rebuilds a derived value. Every builtin returns a string today; the
// other cases exist so a future builtin returning a number is not silently
// stringified.
func toKeyValue(key string, value any) attribute.KeyValue {
	switch v := value.(type) {
	case string:
		return attribute.String(key, v)
	case bool:
		return attribute.Bool(key, v)
	case int64:
		return attribute.Int64(key, v)
	case float64:
		return attribute.Float64(key, v)
	default:
		return attribute.String(key, fmt.Sprint(v))
	}
}

type redactingSpan struct {
	embedded.Span
	inner  trace.Span
	tracer *redactingTracer
}

func (s *redactingSpan) SetAttributes(kv ...attribute.KeyValue) {
	s.inner.SetAttributes(s.tracer.filterAttrs(kv)...)
}

func (s *redactingSpan) AddEvent(name string, opts ...trace.EventOption) {
	cfg := trace.NewEventConfig(opts...)
	rebuilt := []trace.EventOption{
		trace.WithAttributes(s.tracer.filterEventAttrs(cfg.Attributes())...),
	}
	if ts := cfg.Timestamp(); !ts.IsZero() {
		rebuilt = append(rebuilt, trace.WithTimestamp(ts))
	}
	s.inner.AddEvent(name, rebuilt...)
}

// RecordError is rebuilt rather than delegated, and that is the single most
// load-bearing line in this file.
//
// The SDK's RecordError assembles exception.type / exception.message /
// exception.stacktrace internally and calls its own unexported addEvent. None of
// that passes through AddEvent above, so delegating here would redact nothing
// and ship the entire payload — which is precisely the leak PRO-64 exists for.
// So the event is constructed here, from the same inputs the SDK would use, and
// then goes through the ordinary filtered AddEvent path.
func (s *redactingSpan) RecordError(err error, opts ...trace.EventOption) {
	if err == nil || !s.inner.IsRecording() {
		return
	}

	attrs := []attribute.KeyValue{
		attribute.String(attrExceptionType, typeName(err)),
		attribute.String(attrExceptionMessage, err.Error()),
	}
	cfg := trace.NewEventConfig(opts...)
	if cfg.StackTrace() {
		attrs = append(attrs, attribute.String(attrExceptionStack, captureStack()))
	}

	rebuilt := []trace.EventOption{trace.WithAttributes(attrs...)}
	if ts := cfg.Timestamp(); !ts.IsZero() {
		rebuilt = append(rebuilt, trace.WithTimestamp(ts))
	}
	// Caller-supplied attributes are kept, and are filtered along with ours.
	if extra := cfg.Attributes(); len(extra) > 0 {
		rebuilt = append(rebuilt, trace.WithAttributes(extra...))
	}
	s.AddEvent(exceptionEventName, rebuilt...)
}

// SetStatus is the leak nobody listed. recoverAndRecord calls RecordError(err)
// AND SetStatus(codes.Error, err.Error()), so redacting only the event still
// puts the payload on the wire as the status description. It survives in the
// fixture only because otelhttp overwrites the description from the HTTP status
// after the handler returns — an accident of middleware ordering, not a defence.
func (s *redactingSpan) SetStatus(code codes.Code, description string) {
	s.inner.SetStatus(code, s.tracer.provider.contract.ApplyStatusDescription(description))
}

func (s *redactingSpan) AddLink(link trace.Link) {
	s.inner.AddLink(trace.Link{
		SpanContext: link.SpanContext,
		Attributes:  s.tracer.filterAttrs(link.Attributes),
	})
}

func (s *redactingSpan) End(opts ...trace.SpanEndOption) { s.inner.End(opts...) }
func (s *redactingSpan) IsRecording() bool               { return s.inner.IsRecording() }
func (s *redactingSpan) SpanContext() trace.SpanContext  { return s.inner.SpanContext() }
func (s *redactingSpan) SetName(name string)             { s.inner.SetName(name) }

// TracerProvider returns the WRAPPING provider, not the inner one. A span handed
// out by this package must not be a route back to an unredacted tracer.
func (s *redactingSpan) TracerProvider() trace.TracerProvider { return s.tracer.provider }

// typeName reproduces the SDK's typeStr so exception.type keeps the value it
// would otherwise have had. Measured: *errors.errorString for a fmt.Errorf.
func typeName(i any) string {
	t := reflect.TypeOf(i)
	if t.PkgPath() == "" && t.Name() == "" {
		return t.String() // builtin or composite
	}
	return fmt.Sprintf("%s.%s", t.PkgPath(), t.Name())
}

// captureStack mirrors the SDK's recordStackTrace, including its 2048-byte
// limit. The frames differ slightly from the SDK's — this runs one call deeper —
// which does not matter, because the raw value never reaches the wire: the
// contract derives weft.exception.frames from it and drops the input.
func captureStack() string {
	buf := make([]byte, stackTraceLimitBytes)
	n := runtime.Stack(buf, false)
	return string(buf[:n])
}
