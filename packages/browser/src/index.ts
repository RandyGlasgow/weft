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
  const provider = new WebTracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: options.serviceName,
    }),
    spanProcessors: [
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

  // --- Flush on teardown --------------------------------------------------
  // BatchSpanProcessor buffers spans (~5s default). A page that unloads right
  // after an interaction — a click that navigates, or a short-lived SPA view —
  // loses its still-buffered spans, so the interaction shows up with the
  // browser half missing and the backend spans stranded as roots.
  //
  // This is product, not a test affordance: it fires on the real teardown of a
  // real user's page. The fixture-only forced flush is a different thing and
  // lives in the fixture.
  //
  // `pagehide` alone is not enough — mobile Safari frequently never fires it,
  // and the flush is not awaited, so a slow span still in flight is dropped.
  // PRO-61 replaces this with `visibilitychange → hidden` as the primary
  // signal plus a sendBeacon unload path; it is kept as-is here so the
  // extraction changes no behaviour.
  window.addEventListener("pagehide", () => {
    void provider.forceFlush();
  });

  return {
    forceFlush: () => provider.forceFlush(),
  };
}
