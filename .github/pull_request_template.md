<!--
Keep this short. The parts that are not obvious from the diff are the tier
question and the trace-output question — everything else is a checklist.
-->

## Issue

PRO-

## What changed, and why

<!-- One paragraph. Lead with the decision, not the file list; the diff already
     has the file list. If a judgment call went a way a reviewer would not
     guess, say so here rather than leaving it to be found. -->

## Tier

<!-- packages/ ships. fixtures/ is the test bench and never ships. harness/
     drives assertions. The rule: changes expected output => fixture; changes
     only how the stack runs => infra. See docs/adr/ and the root README. -->

- [ ] `packages/` — shipped product
- [ ] `fixtures/` — test bench
- [ ] `harness/` — determinism driver
- [ ] `infra/` — how the stack runs
- [ ] `docs/`
- [ ] `ee/` — separately licensed

If this moves code **between** tiers, state the rule that decided the split:

## Does this change expected trace output?

- [ ] No — trace shape is identical before and after
- [ ] Yes — and the golden forest / harness assertions are updated accordingly

<!-- Determinism is the point of this repo, so a changed tree shape is a
     first-class fact about a PR, not a footnote. If yes, paste the before and
     after span counts and root counts. -->

## Verification

- [ ] `pnpm -r typecheck` — including any new package standalone
- [ ] `make layers` — tier boundaries intact
- [ ] `make lint`
- [ ] `make test`
- [ ] `make dev` comes up clean
- [ ] End to end: one interaction produces the expected tree in Jaeger
      (browser → relay → database, `traceparent` crossing origins)

<!-- curl cannot verify propagation — it takes a browser. Assert against the
     Jaeger API rather than eyeballing the UI:
       curl -s localhost:16686/api/services
       curl -s "localhost:16686/api/traces?service=web&limit=5"
     then walk `references` and count roots per trace. -->

Paste what you observed:

```
```

## Decisions

- [ ] No architectural decision was made here
- [ ] A decision was made and is recorded in `docs/adr/`
- [ ] A decision was made and is **not** recorded yet — say why

<!-- If this contradicts an existing ADR, surface it explicitly rather than
     silently overriding: "Contradicts ADR-000N, but worth reopening because…" -->

## Known-not-fixed

<!-- Pre-existing defects this PR deliberately leaves alone, so a reviewer does
     not report them as regressions. Link the issue that owns each. -->
