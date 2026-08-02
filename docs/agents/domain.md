# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

This repo is **single-context**: one shared domain vocabulary covers every workspace
(`packages/`, `fixtures/`, `harness/`, `ee/`). There is no `CONTEXT-MAP.md` and no
per-package `CONTEXT.md`.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root.
- **`docs/adr/`** — read ADRs that touch the area you're about to work in.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

## File structure

```
/
├── CONTEXT.md
├── docs/adr/
│   ├── 0001-interaction-scoped-trace-ids.md
│   └── 0002-collector-ingest-protocol.md
├── packages/     shipped product
├── fixtures/     test bench
├── harness/      determinism driver
└── ee/
```

The three tiers share one vocabulary on purpose: a fixture and the package that
instruments it must name the same concept the same way, or the conformance suite
ends up asserting against a synonym.

If a workspace's language genuinely diverges from the rest later, that's the signal to split
into a multi-context layout (`CONTEXT-MAP.md` at the root pointing at per-context
`CONTEXT.md` files, each with its own `docs/adr/`). Don't split preemptively.

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `CONTEXT.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal — either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (event-sourced orders) — but worth reopening because…_
