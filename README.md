# weft

One trace tree per user interaction, spanning browser, backend, and database.

## Layout

Three tiers, and which tier a thing belongs to is the whole point:

    packages/         Tier 1 — shipped product (Apache 2.0)
      browser         Interaction-scoped tracing SDK (TypeScript)
      go              Span contract + contract-enforcing TracerProvider (Go)
      node            Server-side Node instrumentation (not started)
      contract        contract.json + conformance suite

    fixtures/         Tier 2 — the test bench; never shipped, no product code
      web             React app that generates realistic interaction fan-outs
      relay-go        Go service with database access
      relay-node      Node hop for the polyglot chain (not started)
      db              Schema and idempotent seed

    harness/          Tier 3 — determinism and conformance driver

    ee/               Enterprise-licensed source
    infra/local-stack Runnable environment
    docs/             Documentation, ADRs, and span attribute conventions

Shipped applications go in `apps/`. Nothing qualifies yet, so the directory
does not exist — an empty directory does not survive a clone and is an
invitation to misuse. `mkdir apps` costs a second when the first one arrives.

### Which tier does this go in?

**Changes expected output ⇒ fixture. Changes only how the stack runs ⇒ infra.**

Seed rows and schema decide the shape of the trace under assertion, so they are
a fixture (`fixtures/db`). A stock Postgres image is plumbing, so it is infra.

### Boundaries

Two rules, enforced by `make layers`:

- Code outside `ee/` must never import from `ee/`.
- `packages/` must never import from `fixtures/` or `harness/` — shipped code
  cannot depend on the test bench.

`fixtures/web` depending on `@weft/browser` is the intended direction: the
fixture consuming the SDK *is* the integration test.

## Getting started

    make dev

Jaeger UI at http://localhost:16686

Use `make dev-fresh` after editing `fixtures/db` — a plain `make dev` on a
merely stopped stack reuses the existing Postgres data directory and skips the
seed scripts silently. `make down` tears everything down and is destructive on
purpose.

There is no build step for the TypeScript packages yet — `main` resolves to
source and Vite compiles it. The near-term goal is determinism, not
distribution.

    make test        90+ checks, no Docker
    make test-e2e    drives a real browser and the live stack
    make layers      tier boundaries

## We do not store exception messages

By default, `exception.message` never leaves the process, and neither does the
error string a recover-middleware passes to `SetStatus`. You keep
`exception.type` and a bounded frame list — enough to know what threw and
where — without the record the code happened to be holding when it did.

This is not an allowlist feature, and an allowlist cannot do it: `exception.message`
is free text assembled at the throw site, so the field passes the list while its
contents are unbounded. `fixtures/relay-go` has a `/api/patient` route that
panics while formatting a synthetic patient record, precisely so this is
demonstrable rather than asserted.

Every attribute is default-deny against `packages/contract/contract.json`, and
it is enforced in three places independently — the Go SDK, the browser SDK, and
the collector — so a service running our SDK without our collector is still
safe, and a service running our collector without our SDK is too. See
[ADR-0005](docs/adr/0005-the-exception-surface-is-not-span-attributes.md).

## Licensing

Everything outside `ee/` is Apache 2.0. `ee/` is separately licensed.
Code outside `ee/` must never import from it.
