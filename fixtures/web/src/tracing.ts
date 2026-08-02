// Tracing bootstrap for the web fixture.
//
// This MUST be imported before React renders (see main.tsx) so that
// initTracing patches window.fetch before any request is issued.
//
// Everything product lives in @weft/browser. What is left in this file is
// test-bench affordance only, by the rule that decides the tier: it changes
// the expected output, so it is a fixture. Three things qualify — the clock-skew
// knob, the forced-flush hook, and the settled-interactions log — and none may
// leak into the SDK.
import { initTracing } from "@weft/browser";
import type { InteractionEnd } from "@weft/browser";

// --- Clock skew (fixture) -------------------------------------------------
// The browser clock is the end user's device clock; the server's is not. That
// skew is invisible in a local single-host setup (browser and server share one
// clock), which makes "timestamps look fine" a false all-clear. This knob makes
// skew a thing we can inject and test: `?skewMs=3000` shifts every browser span
// timestamp +3s relative to the server. Read from the URL so one build tests any
// offset (CI just varies the query string); default 0 = no-op.
//
// Applied before initTracing so the patched clocks are in place for the first
// span the SDK creates.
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

const tracing = initTracing({
  serviceName: "web",
  // The localhost fallback is a fixture affordance — @weft/browser requires an
  // explicit endpoint precisely so a shipped app cannot inherit this default.
  otlpUrl: import.meta.env.VITE_OTLP_URL ?? "http://localhost:4318/v1/traces",
  // Must match the relay-go origin, or the fixture produces two separate
  // traces instead of one — the silent failure the READMEs warn about.
  propagateTraceHeaderCorsUrls: [/http:\/\/localhost:8080/],
});

// --- Forced flush (fixture) -----------------------------------------------
// Test hook: lets the harness force an export before closing the page instead
// of waiting out the batch delay, which is what makes the 100x determinism loop
// deterministic. Not used by the app, and deliberately not shipped — an SDK
// that exposes this exposes a hook only a test bench should ever call.
(window as unknown as { __flushTraces?: () => Promise<void> }).__flushTraces =
  () => tracing.forceFlush();

// --- Settled interactions (fixture) ---------------------------------------
// The harness used to decide an interaction was over by watching for the
// "Fan-out completed" text, then flush. That is a race, and PRO-61 measured it:
// the UI says done at the response, but instrumentation-fetch does not end the
// last span for another 300 ms, so the flush went out before the span existed.
//
// `onInteractionEnd` is the SDK capability that answers the question properly —
// it fires when the trace has actually gone quiet, which is strictly later than
// anything the DOM can tell you. Recording the results in a global is the
// fixture half: a global is an invocation surface the SDK must never install
// itself (ADR-0001), and the array is only interesting to a test bench.
const settled: InteractionEnd[] = [];
tracing.onInteractionEnd((interaction) => settled.push(interaction));
(window as unknown as { __weftSettled?: () => InteractionEnd[] }).__weftSettled =
  () => settled;

export {};
