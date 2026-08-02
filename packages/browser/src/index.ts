/**
 * Interaction-scoped tracing.
 *
 * OpenTelemetry gives you a span per fetch. This gives you a span per
 * interaction: one root opened on user input, held through the resulting
 * request fan-out, closed when the UI settles.
 *
 * "When the UI settles" has no clean answer. Candidate signals: network
 * quiescence, render completion, absence of pending promises. Expect this
 * to be empirical and slightly ugly — that is why it is worth owning.
 *
 * Version-sensitive: pinned to the OTel JS 2.x line. In 2.x the SDK dropped
 * `provider.addSpanProcessor(...)` — span processors are passed to the
 * WebTracerProvider constructor via `spanProcessors` — and the `Resource`
 * class was removed in favour of `resourceFromAttributes`.
 */
import { WebTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-web";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { ZoneContextManager } from "@opentelemetry/context-zone";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { FetchInstrumentation } from "@opentelemetry/instrumentation-fetch";
import { UserInteractionInstrumentation } from "@opentelemetry/instrumentation-user-interaction";
import { InFlightSpanTracker, registerTeardownHandlers } from "./teardown";

export { ATTR_ABANDONED, ATTR_TRUNCATED } from "./teardown";

export interface TracingOptions {
  /**
   * `service.name` on every span this SDK emits. Part of the canonical
   * identity a trace is compared on, so it names the deployed service rather
   * than describing it.
   */
  serviceName: string;

  /**
   * OTLP/HTTP traces endpoint, e.g. `https://collector.example.com/v1/traces`.
   * Required, and deliberately without a localhost default: a shipped SDK that
   * silently points at the developer's machine fails quietly in production.
   */
  otlpUrl: string;

  /**
   * Origins that should receive a `traceparent` header on cross-origin fetch.
   *
   * CRITICAL for any app whose API is on a different origin: without a match
   * here the browser will NOT inject `traceparent`, and the frontend and
   * backend show up as two separate, individually valid-looking traces. That
   * is much harder to notice than an outright error. Omit only when every
   * instrumented request is same-origin.
   */
  propagateTraceHeaderCorsUrls?: (string | RegExp)[];
}

export interface TracingHandle {
  /**
   * Export everything currently buffered. Resolves once the batch processor
   * has handed it to the exporter.
   */
  forceFlush(): Promise<void>;
}

/**
 * Install the browser tracing pipeline.
 *
 * MUST be called before anything issues a request — the FetchInstrumentation
 * patches `window.fetch` here, and requests made before that call escape
 * instrumentation entirely.
 */
export function initTracing(options: TracingOptions): TracingHandle {
  // Tracks started-but-unended spans so teardown can close them rather than
  // lose them. Registered BEFORE the batch processor so that when it ends a
  // span at teardown, the batch processor's onEnd still runs and the span
  // reaches the buffer in time for the same flush.
  const inFlight = new InFlightSpanTracker();

  const provider = new WebTracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: options.serviceName,
    }),
    spanProcessors: [
      inFlight,
      new BatchSpanProcessor(new OTLPTraceExporter({ url: options.otlpUrl })),
    ],
  });

  // ZoneContextManager (CRITICAL): keeps the active span attached across the
  // async boundary of fetch(), so the fetch spans nest under the
  // user-interaction span instead of becoming disconnected roots.
  // W3CTraceContextPropagator (CRITICAL): emits/reads the `traceparent` header
  // so the browser trace joins the backend trace. This is the SDK default, but
  // we register it explicitly to be unambiguous per the shared contract.
  provider.register({
    contextManager: new ZoneContextManager(),
    propagator: new W3CTraceContextPropagator(),
  });

  registerInstrumentations({
    instrumentations: [
      new FetchInstrumentation({
        propagateTraceHeaderCorsUrls: options.propagateTraceHeaderCorsUrls,
        // Clears the PerformanceResourceTiming entries after each request so
        // the resource buffer does not fill up during repeated fan-outs.
        clearTimingResources: true,
      }),
      new UserInteractionInstrumentation(),
    ],
  });

  // --- Teardown -----------------------------------------------------------
  // Product, not a test affordance: this fires on the real teardown of a real
  // user's page. The fixture-only forced flush is a different thing and lives
  // in the fixture.
  //
  // See teardown.ts for why flushing alone was never enough: the spans that go
  // missing are the ones that had not ended yet, and no flush can export those.
  registerTeardownHandlers(provider, inFlight);

  return {
    forceFlush: () => provider.forceFlush(),
  };
}
