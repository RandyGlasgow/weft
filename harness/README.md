# harness

Tier 3: the determinism and conformance driver. Barely started — one test.

It drives `fixtures/` through the same interaction repeatedly, collects the
resulting spans, canonicalizes each trace into a comparable form, and asserts
the forest is identical across runs. Non-determinism in the trace tree is the
defect it exists to catch.

Lands in PRO-74 (canonicalizer) and PRO-75 (goldens). It may import from
`fixtures/` and `packages/`; nothing in `packages/` may import from here.

## What is here now

`abandonment.test.mjs` (PRO-61) — drives one interaction, abandons it mid-flight,
and asserts every request it started is reported. Run with `make test-e2e`
against a live stack; it is deliberately outside `make test`, which must stay
runnable without Docker.

Two things it establishes that PRO-74 should inherit rather than rediscover:

- **It reads the collector's `file` exporter, not Jaeger.** Jaeger is a search
  index with an ingest delay, and asserting against it injects false
  non-determinism into the measuring instrument. The sink pipeline in
  `infra/local-stack/collector.yaml` is unbatched for the same reason.
- **Teardown cannot be measured from the browser side.** Playwright's CDP request
  events do not report requests issued from a document being discarded, so a
  browser-side listener reports "nothing was sent" for transports that provably
  arrived. That false negative is convincing and costs real time.

PRO-74 is expected to absorb this test; it is a narrow first case, not a design
for the canonicalizer.
