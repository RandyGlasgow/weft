package main

import (
	"context"
	"fmt"

	instrumentation "github.com/protoworx/weft/packages/go"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.26.0"
)

// serviceName is what this process calls itself in every span it exports, and
// it is part of the canonical identity the harness compares across runs — so it
// is a fixture-visible name, not a label.
//
// Env-overridable because PRO-76 runs this same binary as several hops in one
// chain. Two hops reporting the same service name would collapse into one node
// in any trace view, so hop identity has to be configuration rather than a
// recompile. Default matches the directory.
func serviceName() string {
	return getenv("OTEL_SERVICE_NAME", "relay-go")
}

// initTracer wires an OTLP/gRPC trace exporter (insecure) pointed at the
// collector, a BatchSpanProcessor, and a resource naming this service.
// It returns a shutdown func that flushes the batch processor.
//
// PRO-64: the provider registered globally is the SDK's provider WRAPPED by the
// contract redactor, so nothing in this process can emit an unclassified
// attribute, a raw exception message or a status description carrying an error
// string. The wrap has to happen here, at the only place a TracerProvider is
// constructed, because everything that produces spans — otelhttp, otelpgx, the
// recover middleware — reaches its tracer through the global.
//
// It is deliberately NOT a SpanProcessor. See packages/go/redact.go for why Go
// has no processor-layer seam for this; briefly, OnEnd receives an immutable
// snapshot and ReadOnlySpan cannot be implemented outside the SDK.
func initTracer(ctx context.Context) (func(context.Context) error, error) {
	endpoint := getenv("OTEL_EXPORTER_OTLP_ENDPOINT", "collector:4317")

	exp, err := otlptracegrpc.New(ctx,
		otlptracegrpc.WithEndpoint(endpoint),
		otlptracegrpc.WithInsecure(),
	)
	if err != nil {
		return nil, err
	}

	res, err := resource.New(ctx,
		resource.WithAttributes(semconv.ServiceName(serviceName())),
	)
	if err != nil {
		return nil, err
	}

	contract, err := instrumentation.Load()
	if err != nil {
		return nil, fmt.Errorf("loading span contract: %w", err)
	}
	// Fail closed. A contract that violates its own invariants redacts in ways
	// that look like instrumentation bugs, and the one invariant that matters
	// here — identity implies not dropped — is silent when it breaks.
	if errs := contract.Validate(); len(errs) > 0 {
		return nil, fmt.Errorf("span contract is invalid: %v", errs)
	}

	tp := sdktrace.NewTracerProvider(
		sdktrace.WithBatcher(exp), // BatchSpanProcessor
		sdktrace.WithResource(res),
	)
	// nil drift handler: report each distinct unclassified key once per process
	// through otel.Handle, so a dropped attribute shows up in the logs without
	// one line per request.
	otel.SetTracerProvider(instrumentation.WrapTracerProvider(tp, contract, nil))

	// Shutdown belongs to the SDK provider, not the wrapper — the wrapper holds
	// no buffers and the batch processor is what has to be flushed.
	return tp.Shutdown, nil
}
