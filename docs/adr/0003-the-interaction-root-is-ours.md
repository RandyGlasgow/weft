# ADR-0003: The interaction root is ours

Status: accepted (PRO-62)

Closes the item ADR-0001 left under "Not settled here".

## Context

One physical click on the web fixture produced **three** root spans with three
different trace IDs. Not three event types — three `click` spans, from one
click, with identical start timestamps to the microsecond. Only one of them held
the fetches; the other two were empty. Measured 212 orphan roots across 106
traces, dead stable.

Stable, because the count is *listeners minus the winner*.
`@opentelemetry/instrumentation-user-interaction` opens one root span per
**listener invocation**, and the page has three click listeners: React's
delegated capture and bubble listeners on the root container, plus one on the
button. Add a click listener anywhere and the orphan count goes to three.

The clutter was never the problem. The problem is that *which* listener wins is
a property of framework internals — delegation, capture/bubble order, any async
in the handler — so the same click can produce a differently shaped tree between
renders. A tree whose shape depends on that cannot be a golden, which makes this
a blocker for the entire harness chain rather than a cosmetic complaint.

The library does dedupe. Just not on the path we can use. It has two:

```js
// _patchAddEventListener — keys off the event object, so later listeners for
// the same event nest under the first. One trace.
parentSpan = plugin._eventsSpanMap.get(event);
const span = plugin._createSpan(target, type, parentSpan);

// _patchZoneRunTask — no parent, no event map. A span created with no parent
// context is a root. Three listeners, three roots.
span = plugin._createSpan(target, task.eventName);
```

It takes the Zone path whenever `Zone` is on `window`, and we put it there:
`ZoneContextManager` is the only thing that keeps the active span attached
across `fetch()`'s async boundary, and without it the backend spans do not nest
at all. **The context manager that makes cross-service nesting work is the same
one that disables interaction-root dedup.** Both are properties of a library we
ship, in direct tension, and no configuration reconciles them.

A second defect was found while measuring the first, and it rules out the
narrow fixes on its own. The winning root was **2.8 ms while its own child was
553 ms** — the library ends the root when the zone's task count hits zero, which
happens long before the fan-out completes. A parent shorter than its child is
not a root that has been deduplicated wrong; it is a root that does not mean
what the name says.

## Decision

**We own the interaction root.** `@opentelemetry/instrumentation-user-interaction`
is removed as a dependency and `packages/browser/src/interaction.ts` replaces it.

The tension dissolves once you notice the two requirements live at different
layers:

> **The dedup belongs at the listener layer and the async propagation belongs at
> the zone layer.** The library forces a choice between them because it
> implements both at one seam. Patching `addEventListener` takes both.

Our wrapper sits above zone.js's own `addEventListener` patch. It keys a
`WeakMap` on the event object, so every listener for one click receives the same
root span, and it runs each listener inside `context.with(root)` — which under
`ZoneContextManager` forks a zone, so anything async the handler starts still
sees the root. Cross-service nesting is untouched: it is still Zone doing that
work. No zone.js internals are referenced.

Three further calls, each of which changes what the harness sees:

**The root closes on subtree quiescence.** A span processor counts open spans per
trace; since the interaction root is the only root of its trace, every other span
in it descends from the root, so counting by trace ID and counting descendants
are the same thing. When the count reaches zero and stays there for a quiet
period (500 ms), the root closes. A 30 s ceiling exists because quiescence is not
guaranteed to arrive — a handler that starts a poll keeps scheduling work in the
interaction's zone forever — and a capped root is marked
`weft.interaction.unsettled` so its duration is not read as a measurement.

**The root's end time is its last child's end time, not the moment we notice.**
This is the difference between an interaction duration and an interaction
duration plus 800 ms of instrument. `instrumentation-fetch` captures its end
timestamp at response time and only calls `span.end(endTime)` 300 ms later, so
child end times are honest and the root inherits that honesty. Measured: root
525.3 ms against a slowest child of 523.0 ms. It also keeps the settle window out
of every root duration, which matters for PRO-63 — a timer-derived duration would
put jitter into the one number the determinism gate compares.

**A click that starts nothing is still a root**, with its end time equal to its
start time. A click that did nothing is a real user action, and suppressing empty
roots would make root count depend on what the handler did — putting the UI's
behaviour back into the tree shape, which is the property this whole decision
exists to remove.

### Rejected

**`shouldPreventSpanCreation`.** The cheap lever, and it does not work. The hook
fires *after* `tracer.startSpan`, so every suppressed listener leaves a span that
has started and will never end. Under PRO-61's teardown tracker those get
force-ended and exported as bogus `weft.abandoned` roots — the config hook trades
three honest roots for three dishonest ones. Selecting "the real listener" by
target and phase would also have been fragile against any React internals change.

**Coalescing `pointerdown → mouseup → click`,** which the issue originally
prescribed. All three roots were already `click`; only `click` is instrumented at
all. The axis is listener count, and coalescing by event type is a no-op on it.
Recorded because it is the kind of plausible fix that survives review.

**Dropping ZoneContextManager for the non-Zone path,** which dedupes correctly.
It ends the root as soon as the listener returns, and it loses the async
propagation the whole trace tree depends on. It fixes the count by breaking the
thing the count is for.

## Consequences

- We maintain event-listener patching. It is roughly 120 lines, it is the same
  technique the library uses on its non-Zone path, and it is now the SDK's
  business to keep working. `removeEventListener` has to resolve a caller's
  listener back to our wrapper, and the wrapper index is keyed by capture flag —
  the library's is not, which silently collapses a capture and a bubble
  registration of the same function into one.
- We lose the library's history-API patching, which renamed the interaction span
  to `Navigation: <url>` on SPA route changes. Nothing depends on it today. If
  it is wanted back it is ours to write.
- `initTracing` must run before the application registers any listener — the
  same ordering requirement `FetchInstrumentation` already has, now load-bearing
  for a second reason.
- The interaction root is a span that is open for the length of the interaction,
  so it is routinely one of the spans in flight at teardown. `settleQuiescent()`
  runs before the force-end path for that reason: an interaction that finished a
  moment before the user navigated away would otherwise be marked
  `weft.abandoned`, reintroducing one level up the exact false positive
  ADR-0002's two-marker split exists to prevent.
- The settle window is a heuristic and will be wrong for some app. A handler
  that waits more than ~800 ms of dead air before issuing its first request gets
  split into a root plus orphans. `settleMs` is an option; the error is
  asymmetric and the default errs long, because too long only delays the export
  while too short corrupts the tree.

## Not settled here

The browser tree is now stable run to run. **The backend subtree is not.**
`relay-go` emits a `prepare SELECT` span only the first time a statement is
prepared on a pooled connection, so identical interactions produce eight or nine
of them depending on which connection they drew and what ran before. That is
genuine non-determinism, in the server, from connection-pool state — and it means
PRO-63's "100 identical trees from 100 identical interactions" is unachievable on
raw spans by any amount of browser-side work. Something has to canonicalize it.
Owned by PRO-74; recorded here because it was found by the test written for this
decision and it changes what PRO-63 can promise.
