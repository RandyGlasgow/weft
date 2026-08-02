# web

React fixture that generates realistic interaction fan-outs: one click, several
concurrent requests. A single fetch would not show whether the grouping problem
is real.

It depends on `@weft/browser` via `workspace:*` and imports it directly. That
is deliberate — the fixture consuming the SDK *is* the integration test, so a
broken export surface fails here rather than in someone else's app. There is no
build step: the package resolves to TypeScript source and Vite compiles it.

**The failure to watch for:** if `traceparent` is stripped anywhere between
here and the backend, you get two valid-looking traces instead of one broken
one. That is much harder to notice than an outright error.

## What `src/tracing.ts` still holds

Only test-bench affordance. The SDK bootstrap moved to `packages/browser` in
PRO-72; what stayed did so by the tier rule — it changes expected output, so it
is a fixture:

- **forced flush** (`window.__flushTraces`) — a test hook so the harness need
  not wait out the batch delay. Built on the `forceFlush()` the SDK handle
  exposes; the *global* is the fixture part.
- **settled interactions** (`window.__weftSettled`) — an array the harness polls
  to know an interaction is genuinely over. Built on the SDK's
  `onInteractionEnd()`; again, the global is the fixture part. This replaced
  waiting for the "Fan-out completed" text, which is a race: the UI says done at
  the response, ~300 ms before `instrumentation-fetch` ends the last span.
- **clock skew** (`?skewMs=`) — so skew is a thing the harness can inject, since
  a local single-host stack shares one clock and makes "timestamps look fine" a
  false all-clear. Applied before `initTracing` so the patched clocks are live
  for the first span.

The **teardown path** (`pagehide` → force-end open spans → flush) went the other
way: it fires on a real user's page unload, so it is product and ships in
`@weft/browser`. See ADR-0002.

One click here really is one trace. That is PRO-62's doing and not the default —
see ADR-0003 for what the upstream user-interaction instrumentation did instead.
