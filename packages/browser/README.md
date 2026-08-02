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

Call it before anything issues a request — it patches `window.fetch`, and a
request made before that call is not instrumented at all. In practice that
means the first import in the entry module, above the framework imports.

`otlpUrl` is required and has no localhost default on purpose: an SDK that
silently points at the developer's machine fails quietly in production.

## What is deliberately not here

`initTracing` returns a handle with `forceFlush()` — a legitimate lifecycle
call. What is *not* exported is a global test hook that reaches in and forces
an export; `fixtures/web` installs `window.__flushTraces` on top of the handle
for the harness's benefit. The rule is the tier rule: it changes expected
output, so it is fixture. An SDK that ships it exposes a hook only a test bench
should ever call.

The clock-skew knob (`?skewMs=`) is fixture for the same reason.

## Teardown flush

Flushing on teardown *is* product — a real user's page really does unload
mid-interaction, and the buffered browser half is really lost. Today that is a
`pagehide` listener, carried over unchanged from the fixture. It is known
insufficient: mobile Safari frequently never fires `pagehide`, and the flush is
not awaited, so the slowest span — the interesting one — is still dropped.
PRO-61 fixes it here, with `visibilitychange → hidden` as the primary signal.

## Versions

Pinned to the OTel JS 2.x line. Two 2.x breaks to remember before touching the
bootstrap: `provider.addSpanProcessor(...)` is gone (span processors go to the
`WebTracerProvider` constructor via `spanProcessors`), and the `Resource` class
was replaced by `resourceFromAttributes`.
