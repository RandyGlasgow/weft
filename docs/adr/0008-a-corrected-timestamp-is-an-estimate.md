# 8. A corrected timestamp is an estimate

Status: accepted (PRO-66)

## Context

The browser clock is the end user's device clock. It is arbitrary and it is
routinely wrong, and a local stack hides that completely: headless Chromium and
the collector share one host, so "the timestamps look fine" is a false
all-clear. `?skewMs=N` (a fixture, per ADR-0001) makes the production case
reproducible by shifting every browser span by N ms.

PRO-74 left the cross-process ordering invariant **reported rather than
asserted**, on the grounds that judging two uncorrected clocks needs a threshold
and a threshold drifts out of calibration with the clocks it measures. PRO-66
was supposed to earn that assertion. Its acceptance criterion was: skew is
injected, correction applied, parent-child ordering holds.

Correction is built and it works. The assertion is still not earned, and this
records why — because the reason is not a shortfall in the implementation but a
property of what a corrected timestamp is.

## Decision

**Correct at ingest, per batch, on the collector.** Two stock processors do it,
and no custom collector distribution or Go code was needed:

- `resource/sent` lifts the client's send-time off the request header
  (`include_metadata: true` on the receiver). It has to be a *resource*
  attribute, not a span attribute, and that is the whole design — a resource
  attribute is set once per `ResourceSpans`, so the OTTL block that reads it
  runs in `context: resource` and evaluates `Now()` exactly once for the batch.
  Lifting it onto spans re-evaluates receipt time per span and gives every span
  in one batch a slightly different offset.
- `transform/skew` computes `offset = receipt - sent - rtt/2` once per batch and
  adds it to every span's start and end.

**Correction runs before the contract, and before storage.** The contract's
`keep_keys` deletes the raw send-time, so order matters in the pipeline; and
correcting after storage means every query has to know about the fix forever.

**The client reports its own round trip.** `receipt - sent` alone is not the
skew: writing the browser clock as collector-clock + S, `sent = T_export + S`
and `receipt = T_export + transit`, so `offset = transit - S` and a corrected
span lands at `T_true + transit` — late by one transit, which is the unsafe
direction, because a parent placed late can start after the child it caused.
Measured, that transit was 4-6 ms against a true parent-to-child gap of the same
order. The SDK therefore reports its previous export's round trip and ingest
subtracts half of it.

**Keep the offset, not the raw timestamps.** PRO-66's description asked for the
raw client timestamp stored alongside the corrected one. The offset is stored
instead: `raw = corrected - offset` recovers it exactly, it is one resource
attribute per batch rather than two high-cardinality attributes per span, and
the offset is the thing actually read when diagnosing a bad correction.
`identity: false` is not a close call — it differs per batch, so identity would
give every interaction its own canonical forest and PRO-74's gate would never
pass again.

**Only clients that stamp a send-time are corrected.** `relay-go` exports over
gRPC and stamps nothing, so its spans pass through untouched — verified. On this
stack it shares the Docker VM clock with the collector anyway, so correcting it
would subtract network transit from spans that have no skew.

## What this does not earn

**Cross-process ordering stays reported, not asserted.** A corrected timestamp
is an estimate, and this estimate's error is larger than the quantity the
invariant asks it to resolve.

The residual after subtracting half a round trip is however much this batch's
uphill leg differed from the average of the previous one's two legs. The uphill
leg carries kilobytes of spans against a near-empty response, so it is
systematically the slower half. Measured across runs, one injected 3000 ms of
skew produced batch offsets from -2987 to -3011 ms — a spread of ~23 ms, so a
per-pair error up to ~12 ms either way. The gap being judged, browser fetch to
`relay-go` server span, is 2-8 ms on this stack.

Two assertions were written and both flaked:

- *No cross-process violations* went 0, then 1 of 0.99 ms, then 0.
- *Median cross-process gap is positive* — which costs no tuned constant, since
  zero is the invariant's own boundary — came out at -2.82, -3.62 and -9.85 ms
  on runs where the two batch offsets happened to land far apart.

A gate that fails half the time for no defect is worse than one that states what
it did not check. That is the judgement PRO-74 made and it still holds; what
changed is the reason. It is no longer "the clocks are uncorrected". It is "one
way correction cannot resolve finer than the network it is measured over," and
on a single-host stack the network and the signal are the same size. This is the
*hardest* case, not the easiest: in production a 20-100 ms browser-to-server gap
would dwarf the same estimator error.

What the harness does assert is binary and carries no tuned constant: correction
ran, every batch offset recovers the injected skew to within half of it, server
spans were left alone, durations survived, and spans that shared a batch offset
kept their order.

The load-bearing one is none of those. It is a join between the two sink files:
the same span is in both, so `corrected - raw` must equal the batch's reported
offset to the nanosecond, on both ends. That is exact rather than approximate,
and it is the only assertion here that pins the *direction* of the shift —
everything else survives a correction applied backwards, because a span moved
+3000 ms instead of -3000 ms still carries an offset, still moves rigidly, and
still has its duration. Planted mutations confirm it: a sign flip, a dropped
end-time statement and a per-span offset were each caught, and the per-span one
went red in three places at once.

## `rtt/2` is not covered by anything

One planted mutation survived: **deleting the half-round-trip subtraction
changes no assertion**. That is recorded rather than quietly tolerated, because
ADR-0007 deleted two guards for exactly this and the same argument applies here
with a complication.

It cannot be asserted. The correction it makes is ~5 ms, and the offset spread
it has to be visible against is ~23 ms, so any threshold that caught its absence
would fire constantly when it was present.

And it is not obviously worth its cost. Measured both ways: without it, offsets
for 3000 ms of injected skew landed in -2992.2..-2999.8 — a 7.6 ms spread, every
pair biased late by roughly one transit, violations consistently -0.2 to -8 ms.
With it, offsets landed in -2987..-3011 — a 23 ms spread, violations sometimes 0
of 18 and sometimes 12 of 18. It removes a systematic bias and roughly triples
the variance, because the estimate now carries the previous round trip's noise
as well as this batch's. Neither version earns the ordering assertion.

It is kept because a systematic late bias is the *unsafe* direction — it pushes
parents after the children they caused, every time, rather than scattering — and
because a one-way estimate that ignores transit is knowably wrong rather than
merely imprecise. But it buys a second header, a contract entry, a
`PerformanceObserver` in the SDK, and no test can tell whether it is working.
That is a thin justification and it should be revisited alongside the filtering
question below, not on its own.

## One interaction, one batch

Per-batch correction is only coherent if a trace does not straddle batches, and
under a timed export cadence it reliably does. The interaction root is held open
until its subtree goes quiet (ADR-0003), so it always ends after its children —
and a periodic flush therefore tends to ship the children in one batch and the
root in the next. Measured before the fix: in every trace that spanned two
batches, the `click` root carried a different offset from its own `GET`
children, differing by up to 34 ms.

That is a defect this correction *introduced*. Uncorrected, all browser spans
share one wrong clock and their relative order is exact; corrected per batch,
two spans from a single process can move by different amounts.

So the SDK now exports one interaction per batch: it flushes when an interaction
settles, and the batch processor's scheduled delay is raised to 30 s to act as a
backstop for spans that never belonged to an interaction rather than as the
cadence. Measured after: 0 of 6 interactions split, on every run, with one
distinct offset per interaction.

Flushing from the settle callback is safe because `finish()` ends the root
*before* notifying listeners and `end()` runs the span-processor chain
synchronously, so the root is already buffered when the callback runs. Flushing
any earlier would ship the children and leave the root behind — the exact split
being removed.

The export unit is now the unit of meaning, which is worth having on its own: a
timer that cuts an interaction in half puts a partial trace on the wire for no
reason.

Two residuals. A periodic backstop can always fire mid-interaction — raising it
lowers the odds (~32% at 5 s against a 1.6 s interaction, ~5% at 30 s) but
cannot reach zero, so an interaction longer than the backstop still splits. And
concurrent interactions still share a flush: a settle triggered by one exports
whatever the other has buffered. Neither is exercised by the fixture, which
drives interactions sequentially.

The harness asserts a **count**, not just the absence of splits, and the reason
is a mutation that survived. Zero splits is also what one giant batch produces,
which is exactly what this harness makes when the SDK stops flushing on settle —
the final `forceFlush()` sweeps everything into a single export. With the
flush-on-settle listener deleted, the split assertion stayed green at 1 offset
for 6 interactions. Asserting that the number of distinct offsets equals the
number of interactions catches it, and does so for the right reason.

## The open problem: the offset estimate is noisier than the signal

Interaction-scoped batching makes each interaction internally consistent. It
does nothing about how *accurate* the shared offset is, and that is what still
blocks the ordering assertion.

Every batch re-derives its offset from a single one-way sample, so the estimate
jitters over a ~23 ms range while the drift it is tracking moves over minutes.
Now that each interaction is its own batch, that jitter lands squarely between
interactions: consecutive interactions on one page are corrected by offsets
that can differ by more than the gap being measured.

The ticket's instruction was per-batch rather than per-session, and its reason
was right — clocks drift and jump mid-session, and one session-level offset
silently mis-corrects the tail. But independent per-batch estimation is the
opposite error. Disciplining a clock means tracking slow drift while rejecting
per-sample noise, which is a *filtered* estimate: an exponentially-weighted
average, or minimum-delay sampling, which keeps the sample that queued least and
is what NTP does for the same reason.

Neither is expressible here. OTTL has no cross-batch state and no aggregation,
so the stock collector cannot hold one. `groupbytrace` does not rescue it
either: spans keep the resource they arrived with, so a regrouped trace still
carries its original per-batch offsets. A filter needs a custom collector
processor or an ingest service, and it needs a per-client key to hold state
against — a session identifier that does not exist today.

That is the decision this issue deferred by fitting inside the stock collector,
and it is what to settle before the correction is trusted for more than turning
a 3000 ms error into a ~10 ms one. The alternative worth weighing at the same
time is moving the estimate client-side, where state is unremarkable and
naturally per-session; that needs a real time endpoint, since the collector's
response carries no usable server timestamp and HTTP `Date` is second-granular.

## Not settled here

- **Whether per-batch should survive at all**, given the above. A filtered
  offset needs somewhere to keep state — a custom processor, or an ingest
  service — which is the architectural decision PRO-66 avoided by fitting
  inside the stock collector.
- **Whether the first export should be corrected at all.** It reports no round
  trip, so it is corrected by `receipt - sent` and is biased by a full transit.
  The harness drives a throwaway interaction first and takes its sink offset
  afterwards, which measures the steady state honestly but leaves the cold start
  untested. In production it is the first batch of every page load.
- **Whether `rtt/2` is the right split.** The uphill leg carries the payload and
  is systematically slower than the downhill leg, so half is known to be the
  wrong fraction. A better one exists and is a tuned constant, which is why it
  was not used.
- **Whether the containment invariant is worth asserting once offsets are
  stable.** Corrected slack went negative on 2-6 of 18 pairs, entirely from
  over-corrected batches. It is the other face of the same estimator error.
- **Whether Jaeger and the corrected sink should agree.** They each evaluate
  `Now()` in their own pipeline, so the same span is corrected by two offsets
  microseconds apart. Nothing depends on it today.
