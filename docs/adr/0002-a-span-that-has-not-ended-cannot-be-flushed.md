# ADR-0002: A span that has not ended cannot be flushed

Status: accepted (PRO-61)

## Context

PRO-61 was written against a plausible mechanism: a batch processor exports on a
tick, the slowest span ends last, so the slowest span is the one still in flight
when the page closes. Loss rises with interaction duration. The prescribed fix
followed from that reading — await in-flight spans, move to `sendBeacon`, use
`visibilitychange` as the primary signal, trim attributes to fit the beacon cap.

Measured against a live stack, the mechanism is wrong in a way that changes the
fix, and three of those four prescriptions do not survive.

**Flushing was never the failing step.** Abandon the page 1500 ms after a click,
when every span has ended and is sitting in the batch buffer, and the spans
arrive. Abandon it at 200 ms and every `GET` span is missing while all three
0 ms `click` roots arrive intact. Loss is not proportional to duration; it is
total for one population and zero for the other.

**The transport was never the failing step either.** OTLP 0.221.0 already posts
with `fetch(..., { keepalive: true })`, and `createOtlpSendBeaconExportDelegate`
is deprecated — it forwards to fetch. Both that and a hand-rolled `sendBeacon`
were verified to survive document discard. Adopting `sendBeacon` would have been
a rewrite that bought nothing.

What actually happens is simpler. `instrumentation-fetch` drains a clone of the
response body and then waits a fixed 300 ms — `OBSERVER_WAIT_TIME_MS`, to collect
network timing events — before calling `span.end()`. A `SpanProcessor` only sees
a span at `onEnd`. So for 300 ms past every response, the span is not in the
batch buffer, not in the exporter, not anywhere a flush can reach.

> A span that has not ended cannot be flushed, by any mechanism, ever.

Everything else follows from that sentence.

## Decision

**Teardown ends spans; it does not merely flush them.** A `SpanProcessor` that
records `onStart` and clears on `onEnd` is a registry of live spans, and
`onStart` hands over the writable `Span`, so the same object can be marked and
ended. No instrumentation is patched.

**"Hidden" and "terminal" are different events and get different behaviour.**
`visibilitychange → hidden` also fires on tab switch, app switch and screen
lock. It flushes, which is safe and repeatable. Force-ending there would truncate
healthy in-flight requests every time a user changed tabs, and the real
completion would then be discarded as a double-end. Only `pagehide` with
`persisted === false` is terminal, and only it force-ends. `persisted === true`
is bfcache — the page may come back, so it flushes and truncates nothing.

**A force-ended span is labelled by why it was still open.** Two populations get
caught, and conflating them reports abandonments that never happened:

- No response yet — genuinely abandoned. `weft.abandoned`, and the duration is
  exactly how long the user waited before leaving. This is the span the whole
  ticket exists to save.
- Response already received, span merely inside the 300 ms window — nothing was
  abandoned. `weft.truncated`, and the duration is an upper bound.

In the fixture's three-way fan-out abandoned at 200 ms, that is one abandoned and
two truncated. Marking all three abandoned would have been two false
abandonments with durations inflated 4-5×.

Neither sets span status. The request did not fail; the page went away.

**The keepalive budget is guarded, not accommodated.** Trimming attributes was
dropped: the browser emits 6 spans and 4.6 KB per interaction, 13× under the
60 KB cap — the ticket's "~35 spans" counted relay-go spans, which the Go service
exports itself and which never enter the browser payload. The real hazard is that
crossing the cap disables keepalive with only a `diag.debug`, so the export dies
silently. We detect and say so loudly instead.

## Consequences

Attribute trimming comes back if anyone genuinely approaches the cap, and it is
the only remedy that can work: the 60 KB limit is **cumulative across concurrent
keepalive requests**, so splitting an oversized payload into smaller batches does
not help.

`weft.truncated` durations are overstated by up to 300 ms. The true end time is
recoverable in principle — it is the instant `http.response.status_code` is set —
but reading it means patching every span's `setAttribute` to observe when an
instrumentation writes a particular key. That is a coupling to instrumentation
internals in a package already pinned to the OTel 2.x line, traded for a number
we have explicitly labelled as approximate. Declined; revisit if the bound ever
matters. The attribute is additive, so a sharper end time can be introduced
without invalidating stored traces.

## Not settled here

**Mobile Safari.** It frequently never fires `pagehide`, which is now the only
signal that force-ends. Buffered spans still flush on hidden — the bulk of the
data — but a request genuinely in flight at abandonment is unrecoverable there.
This is a documented gap, not an oversight: the only browser installed for the
harness is Chromium, and even WebKit-on-macOS does not reproduce an iOS trait, so
any mechanism written for it would be unverifiable by the gate PRO-63 is being
built to be. It needs a real-device lane before it needs code.

**The forced-flush race.** The same 300 ms deferral makes the fixture's
`__flushTraces` path racy: the harness flushes on "Fan-out completed", which is
the moment the last branch's body drains, roughly 300 ms before its span exists.
On a warm stack it currently wins; that is luck, not correctness. This is the
"when has the UI settled" question, which belongs to PRO-62 and PRO-74 — it is
not a teardown problem and was deliberately left out of PRO-61.

**Answered in [ADR-0003](0003-the-interaction-root-is-ours.md) (PRO-62):** the
SDK now closes an interaction root on subtree quiescence and exposes
`onInteractionEnd`, which fires strictly later than anything the DOM can report.
The harness waits on that instead of on UI text. ADR-0003 also records why
quiescent interactions must be settled *before* the force-end path here runs:
otherwise a finished interaction still inside its settle window is marked
`weft.abandoned`, which is this ADR's false positive one level up.
