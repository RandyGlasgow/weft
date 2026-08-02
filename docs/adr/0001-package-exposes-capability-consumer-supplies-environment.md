# ADR-0001: The package exposes capability; the consumer supplies environment

Status: accepted (PRO-72)

## Context

`packages/` ships and `fixtures/` is the test bench. The layer lint enforces the
direction of imports — `packages/` may never import from `fixtures/` or
`harness/` — but an import rule cannot decide the harder question, which comes
up every time logic moves from the fixture into the package it belongs to:

**given one file that works, which half of it ships?**

PRO-72 hit this extracting `fixtures/web/src/tracing.ts` into `@weft/browser`,
and the framing available at the time did not survive contact with the code.
The issue described the split as "teardown flush is product, forced flush is
fixture", which reads as a rule about flushing. It is not. Both are the same
call — `provider.forceFlush()`. Nothing about the flush distinguishes them.

That matters beyond one file. `packages/go` is still a doc stub with the real
instrumentation in `fixtures/relay-go`, and `packages/node` does not exist yet
but PRO-76 needs it. The same extraction will be performed at least twice more,
by someone who was not in this decision. A rule phrased in terms of one file's
specifics gives them nothing to apply, and three SDKs that each drew the line
somewhere different is not a failure the layer lint can detect — none of it is
an illegal import.

## Decision

**The package exposes capability. The consumer supplies environment, policy,
and any global.**

Applied to PRO-72, this decided all three of that ticket's judgment calls, and
it is the reason each went the way it did:

| Thing | Tier | Why |
| --- | --- | --- |
| `TracingHandle.forceFlush()` | package | A capability. Any consumer may legitimately flush before a deliberate teardown. |
| `window.__flushTraces` | fixture | A global. The test bench reaching in, installed on top of the handle in one line. |
| `pagehide → forceFlush` listener | package | Fires on a real user's page unload. Product behaviour, not an affordance. |
| `otlpUrl` (required, no default) | package API; value from consumer | The endpoint is environment. |
| `http://localhost:4318/...` fallback | fixture | A policy choice about *this* deployment. |
| `?skewMs=` clock skew | fixture | Changes expected output. |
| `import.meta.env` reads | fixture | The consumer's build tooling is not the SDK's to assume. |

Three tests, in the order worth applying them:

1. **Would a real user's session exercise this?** If yes it is product, however
   much it looks like test scaffolding. The teardown flush passes this: pages
   really do unload mid-interaction.
2. **Does it change expected output?** If yes it is a fixture. This is the
   existing repo-wide rule and it still decides skew injection.
3. **Does it assume something about the environment the consumer controls?**
   Endpoints, service names, build-tool globals, CORS origins. The package
   takes these as explicit options; it never reads them itself.

Corollaries that follow, and are not separately negotiable:

- **No localhost defaults in shipped code.** An SDK that quietly points at the
  developer's machine fails *silently* in production — spans go nowhere and
  nothing errors. Required option, no fallback.
- **No globals installed by a package.** A global is an invocation surface the
  consumer did not ask for. Return a handle instead and let the caller decide
  whether to expose it.
- **Every package typechecks standalone.** The consuming fixture would typecheck
  the package anyway by following the workspace import, but only under the
  fixture's settings, ambient build-tool types included. A package-local
  `tsconfig.json` with its own `typecheck` script is what catches an
  environment assumption before it reaches someone else's build. This is the
  mechanical enforcement of test 3; the layer lint does not cover it.

## Consequences

- The next extraction — `fixtures/relay-go` into `packages/go`, and whatever
  seeds `packages/node` — applies these three tests rather than reasoning by
  analogy from the browser SDK's specifics.
- A package's option surface grows as things it used to assume become explicit.
  This is the intended direction and should not be optimised away by adding
  defaults back.
- Test 1 will occasionally contradict test 2: behaviour that a real user
  exercises *and* that changes expected output. The teardown flush is exactly
  this — it ships, and it will change what the harness sees when PRO-61 fixes
  it. Test 1 wins; the harness absorbs the change. A shipped behaviour does not
  become a fixture because it is inconvenient to assert against.

## Not settled here

`ZoneContextManager` is required for cross-service nesting — without it the
active span does not survive `fetch()`'s async boundary and the backend spans
do not nest at all — but it also routes
`instrumentation-user-interaction` down a code path that opens one **root**
span per listener invocation, so one click yields one trace per registered
click listener. Both facts are properties of the SDK we ship, and they are in
direct tension inside one library. PRO-62 owns resolving it; no decision is
recorded here yet.

**Resolved in [ADR-0003](0003-the-interaction-root-is-ours.md) (PRO-62):** the
two requirements live at different layers, so the SDK takes both — the dedup at
the listener layer, the async propagation at the zone layer — and the
interaction root becomes ours rather than the library's.
