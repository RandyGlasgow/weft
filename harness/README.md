# harness

Tier 3: the determinism and conformance driver. Not started.

It drives `fixtures/` through the same interaction repeatedly, collects the
resulting spans, canonicalizes each trace into a comparable form, and asserts
the forest is identical across runs. Non-determinism in the trace tree is the
defect it exists to catch.

Lands in PRO-74 (canonicalizer) and PRO-75 (goldens). It may import from
`fixtures/` and `packages/`; nothing in `packages/` may import from here.
