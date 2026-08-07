# @weft/browser

The differentiating piece. Everything else here is commodity.

Keep the dependency surface small — this ships inside other people's
bundles, and bundle size is a real adoption barrier for a frontend SDK.

## Use

```ts
import { initTracing } from "@weft/browser";

const tracing = initTracing({
  serviceName: "checkout-web",
  otlpUrl: "https://collector.example.com/v1/traces",
  propagateTraceHeaderCorsUrls: [/https:\/\/api\.example\.com/],
});
```

Call it before anything issues a request **or registers a listener** — it
patches `window.fetch` and `EventTarget.prototype.addEventListener`, and
anything that happens before that call is not instrumented at all. In practice
that means the first import in the entry module, above the framework imports.

`otlpUrl` is required and has no localhost default on purpose: an SDK that
silently points at the developer's machine fails quietly in production.

## The interaction root

This is the part that is not commodity. OpenTelemetry gives you a span per
fetch; this gives you a span per *interaction* — one root opened on user input,
held through the request fan-out it causes, closed when the trace goes quiet.

One physical click produces exactly one root, and the count does not move when
you add a click listener. That sounds like table stakes and is not:
`@opentelemetry/instrumentation-user-interaction` opens one root per *listener
invocation*, so a React page's three click listeners produced three roots with
three trace IDs from one click — and the one that held the fetches was whichever
listener happened to run the handler. ADR-0003 has the mechanism and why the
root is ours.

The root's end time is its **last child's end time**, not the moment the settle
timer fired, so its duration is the interaction's and carries none of the
instrument's latency.

```ts
tracing.onInteractionEnd(({ traceId, durationMs, settled }) => {
  // The SDK's answer to "has the UI settled" — strictly later than anything
  // the DOM can tell you, because instrumentation-fetch does not end a span
  // until 300 ms after the response.
});
```

Tunable via `interaction`: `events` (default `["click"]`), `settleMs` (default
500) and `maxDurationMs` (default 30 s). The settle default errs long
deliberately — too long only delays the export, while too short splits one
interaction into a root plus orphans.

## What is deliberately not here

`initTracing` returns a handle with `forceFlush()` and `onInteractionEnd()` —
both legitimate lifecycle calls. What is *not* exported is a global that reaches
in and drives them; `fixtures/web` installs `window.__flushTraces` and
`window.__weftSettled` on top of the handle for the harness's benefit. The rule
is the tier rule: a global is an invocation surface the consumer did not ask
for, and installing one is the SDK deciding something that is the consumer's
(ADR-0001).

The clock-skew knob (`?skewMs=`) is fixture for the same reason.

## Clock skew

Two request headers on every export, and both are product rather than fixture —
a real end user's device clock really is wrong, and this is the SDK's half of
correcting it (PRO-66, ADR-0008).

`x-weft-sent-at` is this client's clock at the moment the batch leaves, read
from the same source OTel times spans with. `x-weft-rtt-ns` is the previous
export's round trip, so ingest can subtract half of it and stop charging one-way
network latency to the clock. Neither is configurable and neither carries
anything about the user.

The round trip is measured with a `PerformanceObserver` rather than by reading
`performance.getEntriesByType("resource")`, which returns nothing on a page
running this SDK: `@opentelemetry/instrumentation-fetch` clears the resource
buffer once it has correlated a request. The observer is delivered entries as
they are created and so sees them first.

The correction itself happens at the collector and never here. This package
reports two measurements; it does not adjust its own timestamps.

## Export cadence

Exports are driven by interactions settling, not by a timer. The batch
processor's scheduled delay is raised to 30 s and acts as a backstop for spans
that never belonged to an interaction.

This falls out of the correction above. The collector computes one offset per
batch, so an interaction split across two batches gets two different
corrections and its own spans stop being mutually comparable — and under a timed
cadence that split is the normal case, not a rare one: the interaction root is
held open until its subtree goes quiet, so it always ends after its children and
tends to land in the following batch.

It is also the right unit on its own terms. An interaction-scoped tracer whose
export boundary is a timer puts partial traces on the wire for no reason.

Residuals: a backstop can always fire mid-interaction, so an interaction longer
than 30 s still splits; and concurrent interactions share a flush, since a
settle triggered by one exports whatever the other has buffered.

## Teardown

Ending in-flight spans on teardown *is* product — a real user's page really does
unload mid-interaction. `pagehide` with `persisted === false` force-ends open
spans and labels each by why it was open; `visibilitychange → hidden` flushes
only, because force-ending there would truncate healthy requests on every tab
switch. ADR-0002 has the reasoning, and `docs/attributes.md` the two markers.

Interactions that have already *finished* and are merely inside their settle
window are closed normally first, so navigating away shortly after a successful
click does not report an abandonment that never happened.

Known gap: mobile Safari frequently never fires `pagehide` at all. Buffered
spans still flush on hidden; a request genuinely in flight at abandonment is
unrecoverable there.

## Versions

Pinned to the OTel JS 2.x line. Two 2.x breaks to remember before touching the
bootstrap: `provider.addSpanProcessor(...)` is gone (span processors go to the
`WebTracerProvider` constructor via `spanProcessors`), and the `Resource` class
was replaced by `resourceFromAttributes`.
