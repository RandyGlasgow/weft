// OpenTelemetry browser bootstrap for the web fixture.
//
// This MUST be imported before React renders (see main.tsx) so that the
// FetchInstrumentation patches window.fetch before any request is issued.
//
// Everything below belongs in packages/browser and moves there in PRO-72. The
// @weft/browser import is a stub today; it is here so the workspace link is
// exercised on every dev run and typecheck, rather than being discovered
// broken on the day there is something to import.
//
// Version-sensitive: pinned to the OTel JS 2.x line.
//   @opentelemetry/sdk-trace-web  2.10.0
//   @opentelemetry/sdk-trace-base 2.10.0
//   @opentelemetry/resources      2.10.0
//   @opentelemetry/instrumentation-fetch 0.221.0
// In 2.x the SDK dropped `provider.addSpanProcessor(...)`; span processors are
// now passed to the WebTracerProvider constructor via `spanProcessors`. Also,
// the `Resource` class was removed in 2.x in favour of `resourceFromAttributes`.
import { WebTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-web";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { ZoneContextManager } from "@opentelemetry/context-zone";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { FetchInstrumentation } from "@opentelemetry/instrumentation-fetch";
import { UserInteractionInstrumentation } from "@opentelemetry/instrumentation-user-interaction";
import "@weft/browser";

const OTLP_URL =
  import.meta.env.VITE_OTLP_URL ?? "http://localhost:4318/v1/traces";

// --- Clock-skew harness ---------------------------------------------------
// The browser clock is the end user's device clock; the server's is not. That
// skew is invisible in a local single-host setup (browser and server share one
// clock), which makes "timestamps look fine" a false all-clear. This knob makes
// skew a thing we can inject and test: `?skewMs=3000` shifts every browser span
// timestamp +3s relative to the server. Read from the URL so one build tests any
// offset (CI just varies the query string); default 0 = no-op.
const SKEW_MS = Number(
  new URLSearchParams(window.location.search).get("skewMs") ??
    import.meta.env.VITE_CLOCK_OFFSET_MS ??
    0,
);
if (SKEW_MS) {
  // OTel derives span start times from performance.timeOrigin + performance.now().
  // Offsetting performance.now() (and Date.now() as a fallback) shifts all
  // browser span timestamps by SKEW_MS, simulating an unsynchronized client clock.
  const perf = performance.now.bind(performance);
  performance.now = () => perf() + SKEW_MS;
  const dnow = Date.now.bind(Date);
  Date.now = () => dnow() + SKEW_MS;
}

// Regex used both to decide which fetches get a traceparent header and to
// suppress CORS errors on the timing resources. Kept in one place so the two
// concerns stay in sync.
const API_URL_REGEX = /http:\/\/localhost:8080/;

const exporter = new OTLPTraceExporter({ url: OTLP_URL });

// In 2.x, span processors are supplied to the provider constructor rather than
// added afterwards with addSpanProcessor().
const provider = new WebTracerProvider({
  resource: resourceFromAttributes({
    // Part of the canonical identity the harness compares, so it tracks the
    // fixture's name rather than describing it.
    [ATTR_SERVICE_NAME]: "web",
  }),
  spanProcessors: [new BatchSpanProcessor(exporter)],
});

// ZoneContextManager (CRITICAL): keeps the active span attached across the
// async boundary of fetch(), so the fetch spans nest under the
// user-interaction span instead of becoming disconnected roots.
// W3CTraceContextPropagator (CRITICAL): emits/reads the `traceparent` header so
// the browser trace joins the backend trace. This is the default in the SDK,
// but we register it explicitly to be unambiguous per the shared contract.
provider.register({
  contextManager: new ZoneContextManager(),
  propagator: new W3CTraceContextPropagator(),
});

registerInstrumentations({
  instrumentations: [
    new FetchInstrumentation({
      // CRITICAL: without this the browser will NOT inject `traceparent` onto
      // cross-origin (5173 -> 8080) requests, and the frontend + backend show
      // up as two separate traces — the exact silent failure the README warns
      // about. The regex must match the relay-go origin.
      propagateTraceHeaderCorsUrls: [API_URL_REGEX],
      // Cleans up the PerformanceResourceTiming entries after each request so
      // the resource buffer doesn't fill up during repeated fan-outs.
      clearTimingResources: true,
    }),
    new UserInteractionInstrumentation(),
  ],
});

// --- Flush on teardown ----------------------------------------------------
// BatchSpanProcessor buffers spans (~5s default). A page that unloads right
// after an interaction — a click that navigates, or a short-lived SPA view —
// loses its still-buffered spans, so the interaction shows up in Jaeger with the
// browser half missing and the backend spans stranded as roots. Force a flush on
// pagehide (the reliable teardown signal) to keep the interaction's spans.
window.addEventListener("pagehide", () => {
  void provider.forceFlush();
});

// Test hook: lets the harness force an export before closing the page instead of
// waiting out the batch delay. Not used by the app itself.
(window as unknown as { __flushTraces?: () => Promise<void> }).__flushTraces =
  () => provider.forceFlush();

export {};
