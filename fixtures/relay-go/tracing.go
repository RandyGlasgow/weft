package main

import (
	"context"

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

	tp := sdktrace.NewTracerProvider(
		sdktrace.WithBatcher(exp), // BatchSpanProcessor
		sdktrace.WithResource(res),
	)
	otel.SetTracerProvider(tp)

	return tp.Shutdown, nil
}
