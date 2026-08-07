# harness

Tier 3: the determinism and conformance driver.

It drives `fixtures/` through the same interaction repeatedly, collects the
resulting spans, canonicalizes each trace into a comparable form, and asserts
the forest is identical across runs. Non-determinism in the trace tree is the
defect it exists to catch.

Lands in PRO-74 (canonicalizer) and PRO-75 (goldens). It may import from
`fixtures/` and `packages/`; nothing in `packages/` may import from here.

## What is here now

`abandonment.test.mjs` (PRO-61) — drives one interaction, abandons it mid-flight,
and asserts every request it started is reported.

`interaction-root.test.mjs` (PRO-62) — asserts one physical click produces
exactly one interaction root whose duration is the interaction's, and that the
count does not move when click listeners are added.

Both need a live stack. Run with `make test-e2e`; they are deliberately outside
`make test`, which must stay runnable without Docker.

`identity.test.mjs` (PRO-73) — the identity half of the span contract, and the
exception to the rule above: it is a pure function over checked-in JSON, needs no
stack, and runs in `make test`.

This tier is the *only* consumer of the contract's `identity` field. Each SDK
applies `disposition` before export; canonicalization happens in exactly one
place, here, over spans from every service — so no SDK ever computes a hash.
PRO-74 builds the canonicalizer, and what is assertable before it exists is the
property it rests on: that projecting a span onto its identity attributes absorbs
variation that is legitimate (`pgx.rows_affected`, ephemeral ports, `localhost`
vs production, `/orders/42` vs `/orders/43`) and preserves variation that is not
(different routes, a 500, an abandoned span, a different click target). If that
projection is wrong, the Merkle hashes built on it are wrong in a way that reads
as SDK non-determinism.

It also pins the known gap: two queries against *different tables* still project
to the same identity, because `db.collection.name` does not exist until PRO-77.
That is asserted deliberately, so landing PRO-77 turns it red and whoever lands
it updates the file on purpose rather than discovering the change later.

Four things they establish that PRO-74 should inherit rather than rediscover:

- **They read the collector's `file` exporter, not Jaeger.** Jaeger is a search
  index with an ingest delay, and asserting against it injects false
  non-determinism into the measuring instrument. The sink pipeline in
  `infra/local-stack/collector.yaml` is unbatched for the same reason.
- **Teardown cannot be measured from the browser side.** Playwright's CDP request
  events do not report requests issued from a document being discarded, so a
  browser-side listener reports "nothing was sent" for transports that provably
  arrived. That false negative is convincing and costs real time.
- **Wait for spans, not for a clock.** `relay-go` uses the Go SDK's default
  `BatchSpanProcessor`, whose batch timeout is 5 s — so the backend half of a
  trace lands seconds after the browser half, long after the sink has gone
  quiet. A fixed wait reads as "context propagation is broken"; the next run's
  slice then picks the stragglers up and reads as "two traces". Poll until the
  spans you are asserting on are present.
- **The backend subtree is not deterministic and canonicalization is not
  optional.** `relay-go` emits a `prepare SELECT` span only the first time a
  statement is prepared on a pooled connection, so identical interactions yield
  a different number of them depending on which connection they drew. PRO-63's
  "100 identical trees" is unachievable on raw spans; something has to absorb
  this. Both halves now exist: `identity.test.mjs` proves the contract's identity
  projection drops the data-dependent and ephemeral attributes, and
  `canonical.mjs` absorbs the structural half.

## The canonicalizer and the two green gates (PRO-74)

`canonical.mjs` is the instrument: it groups spans into a forest, absorbs
warm-up artifacts, and reduces each root to a Merkle hash of
`name + kind + identity + sorted(child hashes)`. `sink.mjs` reads the collector's
file exporter. `canonical.test.mjs` asserts the instrument's own properties over
synthetic spans and runs in `make test`; `determinism.test.mjs` is the gate and
needs a stack.

**When the gate goes red, read `canonical.test.mjs` first.** A defect in the
instrument fails there by name — "span name discriminates spans whose identity
attributes are identical" — where the same defect at the gate reads only as "the
SDK is non-deterministic". Every property in that file is pinned by a planted
mutation, so an assertion that stops discriminating is a caught regression rather
than a quiet one.

Three things it is worth knowing before changing any of it:

- **The variance the gate exists to absorb is real and was measured.** Twelve
  identical clicks produced **five** distinct forests. The entire difference was
  `prepare` spans (0–5 per run) and `connect` (0–2) — pgx emits a prepare once
  per statement per pooled connection, so it depends on which connection the
  interaction drew. `pool.acquire` was stable at 9 and is *not* a source of
  non-determinism, contrary to what PRO-74's description assumed.
- **Warm-up spans are absorbed by a name-free rule**: a leaf child whose identity
  projection equals its parent's carries nothing its parent does not already
  carry. Over 320 real spans that rule absorbed exactly the 18 prepares and 2
  connects and nothing else. Nothing here knows what pgx is. The count is
  reported beside the canonical form and never inside it — it varies by design,
  so hashing it would restore the non-determinism the collapse removes, and
  dropping it silently would blind the gate to the pool churn PRO-67 cares about.
- **The cross-process ordering invariant is reported, not asserted — still, and
  now for a better reason.** It used to be that the clocks were uncorrected.
  PRO-66 corrects them and it is *still* not assertable: a corrected timestamp is
  an estimate, and its error (up to ~12 ms per pair, from a ~23 ms spread in the
  per-batch offsets) is larger than the 2-8 ms gap it would be resolving. Both
  candidate assertions were written and both flaked. ADR-0008 has the numbers.
  The *duration* half of the invariant is asserted across the boundary, because a
  duration is a difference of two readings from one clock and skew cancels out.

`skew.test.mjs` is the other half of that picture. This file reads the raw sink
and prints what the clocks did; that one drives `?skewMs=3000`, reads
`spans-corrected.jsonl`, and prints what correction made of it. Its own
assertions are about the correction rather than the ordering: the strongest is a
join across the two sink files, where `corrected - raw` must equal the batch's
reported offset to the nanosecond. That is the only thing pinning the direction
of the shift — everything else in that file passes happily on a correction
applied backwards.

`identity.test.mjs` is different in kind from all of it — the contract's own
assertion about what canonical identity contains — and should outlive the
canonicalizer rather than be folded into it.

The three older end-to-end tests still carry their own sink readers rather than
importing `sink.mjs`. Deliberate: rewriting three working tests changes their
evidence, and that is not this issue's to do.
