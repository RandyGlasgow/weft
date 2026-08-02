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

## What still lives here that shouldn't

`src/tracing.ts` is the entire working browser SDK. PRO-72 extracts it into
`packages/browser` and splits the two flush behaviours that currently sit side
by side in this file:

- **teardown flush** (`pagehide` → `forceFlush`) is product — a page that
  unloads mid-interaction otherwise loses its browser half.
- **forced flush** (`window.__flushTraces`) is fixture — a test hook so the
  harness need not wait out the batch delay.

The clock-skew knob (`?skewMs=`) is fixture too: it exists so skew is a thing
the harness can inject, since a local single-host stack shares one clock and
makes "timestamps look fine" a false all-clear.
