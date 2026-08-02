# ADR-0004: Privacy and determinism are different questions

Status: accepted (PRO-73)

## Context

PRO-73 set out to build one codegen-free source of truth for span semantics,
shared by the browser, Go and Node SDKs. Its design named three categories for
an attribute: `identity` (low-cardinality, canonical, kept), `redact` (never on
the wire, never canonical), and `derive` (a normalization).

Checked against the spans the fixture stack actually emits — 24 attribute keys
across two services — those three categories have no home for three real
attributes:

| attribute | distinct / spans | sensitive? | safe as identity? |
| --- | --- | --- | --- |
| `pgx.rows_affected` | 4 / 11 | no | **no** — encodes database contents |
| `http.response.body.size` | 3 / 4 | no | **no** — data-dependent |
| `network.peer.port` | 4 / 4 | no | **no** — ephemeral, 1:1 with spans |

All three are harmless to ship and genuinely useful when reading a trace. All
three are fatal in the identity set: `pgx.rows_affected` would make the canonical
form vary with the seed data, so the determinism gate could never pass across a
reseed. Filing them under `identity` breaks the gate; filing them under `redact`
throws away good data to work around a modelling gap.

The three categories were collapsing two decisions that are not the same
decision.

## Decision

**An attribute carries two independent fields.**

- `disposition` — `keep` | `drop` | `derive`. May this reach the wire? A
  privacy question, applied by each SDK before export.
- `identity` — boolean. Is this part of canonical identity? A determinism
  question, applied only by the harness.

One invariant binds them: **`identity` implies not dropped.** You cannot
canonicalize on something you deleted. `validate()` enforces it, and every
runner calls `validate()` rather than trusting the file.

Three things follow that were not obvious before building it:

**The two fields have different consumers.** SDKs read `disposition` and act on
it. Only the harness reads `identity`, because canonicalization happens in
exactly one place (PRO-74), over spans from every service — no SDK ever computes
a hash. They share a file rather than a code path, and that is precisely the
drift the contract exists to prevent.

**`identity` belongs on the derive target, never on the derive input.** A derive
input is dropped, so by the invariant it cannot itself be identity-bearing.
`db.query.text` is why the target must be authoritative rather than the two
agreeing: raw SQL is never identity, and the `db.collection.name` derived from
it always is. `url.full` and `url.path` are why there can be only one owner —
two sources, one target.

**A fourth status, `derived`, is required.** Presence can only be judged across a
whole run: `db.system.name` is absent from a click span and that is not drift,
it is a click. So `required`/`planned` are audited against the union of input
keys a run observed. Derive targets are outputs and never appear as inputs, so
the audit is structurally blind to them — `required` or `planned` there would be
a status nothing can ever check. `validate()` rejects it.

Two mechanisms are settled alongside:

**Scope-keyed overrides, not span-name-keyed.** `url.full` means the page on an
interaction root and the request URL on a fetch span. Instrumentation scope is
OTLP-native, present on every span, and is exactly "who emitted this". Span name
is not viable: `otelhttp` names spans `GET /api/orders`, so keying on name means
enumerating routes.

**Derive rules are named builtins, never patterns in the JSON.** A regex in the
contract would have to run under both JavaScript's engine and Go's RE2, which
disagree on lookahead and backreferences. A pattern that works in one SDK and
silently misbehaves in the other is the exact cross-language drift this file
exists to stop.

## Consequences

- Unknown attributes are dropped and **reported**. Default-deny means a new
  attribute from an instrumentation upgrade can neither leak nor destabilize the
  gate; the drift record is what stops the drop being silent. `packages/go` is a
  genuinely independent second implementation, so the shared fixtures are worth
  running rather than ceremony.
- `packages/go/contract.json` is a **copy**, because `//go:embed` cannot reach
  outside its own module. `TestContractCopyMatchesSource` fails the build if the
  two diverge, so the duplicate cannot rot silently. `make contract-sync` re-syncs.
- The layer lint was tightened. It matched a bare `fixtures/` in any import
  string, which flagged `packages/contract`'s own `./fixtures/` directory. The
  rule is about imports that *escape* `packages/`; the pattern now matches only
  the three spellings that can (`../fixtures/`, a Go module path, a workspace
  package name). Its own comment anticipated this: "replace it the day it lies."
- `packages/browser` grew `src/attributes.ts`, a dependency-free module naming
  every attribute the package writes. `contract.test.mjs` fails if any of them is
  unclassified — a check that cannot live in `packages/contract`, which has no
  idea what the browser SDK emits and must never find out by importing it.
- `make test` stopped being vacuous. It now runs 90 checks across four runners
  and needs no Docker.
- **Nothing is wired in.** No SpanProcessor is registered and emitted spans are
  byte-identical to before. PRO-65 turns default-deny on, PRO-64 drops
  `exception.message`, PRO-77 implements the `sql-table` builtin. Each is now a
  registration rather than a policy decision.

## Not settled here

**`target_xpath` is identity-bearing, and that is a calculated risk.** Without it
every click hashes the same and the gate cannot tell button A from button B. But
an app whose markup reads `id="order-42"` puts a record id straight into the
identity set — the exact failure this contract warns about. PRO-74's cardinality
fixture is the guard, not a proof; if the ratio of distinct values to distinct
inputs approaches 1:1, this decision has to be revisited.

**The `url-route` builtin is a heuristic with a stated ceiling.** It masks
segments it recognises (numeric, uuid, ulid, long hex) and leaves everything else
alone. `instrumentation-fetch` has no route table — `otelhttp` escapes this only
because Go's `ServeMux` hands it the pattern. A consumer-supplied route resolver
is the more correct answer per ADR-0001 (a route table is policy) and remains
open; it was not built because the bounded parse covers the fixture surface and
PRO-77 sets the precedent for owning a bounded parse that declines when unsure.

**One file, three runtimes, holds only in this repo.** Go bakes the contract in
at compile time, so once the packages are published independently, "one source of
truth" becomes "three copies that were equal at build time". Publishing is
deferred (`packages/README.md`), and no versioning or compatibility field has
been designed. The `version` field exists and nothing reads it.

**Whether `derive` should support more than one input.** `db.query.text →
db.collection.name` and `url.full → http.route` are both single-source. A rule
needing two inputs (say, `server.address` + `url.path`) has no expression today.
