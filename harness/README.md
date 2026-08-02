# harness

Tier 3: the determinism and conformance driver. Barely started — two tests.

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
  8 or 9 of them depending on which connection they drew. PRO-63's "100
  identical trees" is unachievable on raw spans; something has to absorb this.
  Part of that absorption now exists — `identity.test.mjs` proves the contract's
  identity projection drops the data-dependent and ephemeral attributes — but the
  *structural* half, a prepare span appearing at all, is still PRO-74's.

PRO-74 is expected to absorb the two end-to-end tests; they are narrow first
cases, not a design for the canonicalizer. `identity.test.mjs` is different in
kind — it is the contract's own assertion about what canonical identity contains,
and it should outlive the canonicalizer rather than be folded into it.
