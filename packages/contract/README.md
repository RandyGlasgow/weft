# @weft/contract

One codegen-free source of truth — `contract.json` — that every SDK reads, plus
the conformance fixtures that prove each one honours it.

Codegen-free is the point: a JSON document three runtimes parse, not a schema
compiler with three backends to keep in step. `browser` and `node` import it
natively; `go` embeds it.

## The two axes

Every attribute carries two independent fields, because "may this reach the
wire" and "is this part of canonical identity" are different questions with
different answers. See [ADR-0004](../../docs/adr/0004-privacy-and-determinism-are-different-questions.md).

```json
"pgx.rows_affected": { "disposition": "keep", "identity": false, "status": "optional" }
```

| field | values | question | applied by |
| --- | --- | --- | --- |
| `disposition` | `keep` `drop` `derive` | may this reach the wire? | each SDK, before export |
| `identity` | boolean | is this canonical identity? | the harness, and only the harness |

`pgx.rows_affected` is the case that forced the split: harmless to ship, useful
when reading a trace, and fatal as identity because it encodes the database
contents — the canonical form would vary with the seed data and the determinism
gate could never pass across a reseed.

**Invariant: `identity` implies not dropped.** You cannot canonicalize on
something you deleted. `validate()` enforces it; every runner calls it rather
than trusting the file.

Only the harness reads `identity`. Canonicalization happens in exactly one place
(PRO-74), over spans from every service, so no SDK ever computes a hash. The two
consumers share a file rather than a code path — which is the drift this package
exists to prevent.

## `status`

Presence is only judgeable across a whole run. `db.system.name` is absent from a
click span and that is not drift, it is a click. So `required` and `planned` are
audited against the union of input keys a run observed, never per span.

| status | meaning | absent | present |
| --- | --- | --- | --- |
| `required` | must appear somewhere in a run | **fail** | ok |
| `optional` | may or may not appear | ok | ok |
| `planned` | does not exist yet | reported | **fail** — contract is stale |
| `derived` | produced by a derive rule, not by instrumentation | n/a | ok |

`optional` exists for the teardown markers: a healthy interaction carries neither
`weft.abandoned` nor `weft.truncated`, so `required` would fail every green run.

`derived` exists because derive targets are outputs — they never appear as input
keys, so the audit is structurally blind to them. `required` or `planned` on a
derive target would be a status nothing can ever check, and `validate()` rejects it.

## Overrides are keyed by instrumentation scope

`url.full` means the page on an interaction root and the request URL on a fetch
span. Scope is OTLP-native, on every span, and is precisely "who emitted this".

```json
"overrides": {
  "@weft/browser": {
    "url.full": { "disposition": "derive", "to": "page.route", "rule": "url-route", ... }
  }
}
```

A click is not an HTTP request and has no route, so the interaction root derives
`page.route` rather than `http.route`.

Span *name* would be a bad key: `otelhttp` names spans `GET /api/orders`, so
keying on name means enumerating routes — unbounded, and PRO-77 rewrote query
span names on top of that.

## Derive rules are named builtins

Never patterns in the JSON. A regex in the contract would have to run under both
JavaScript's engine and Go's RE2, which disagree on lookahead and
backreferences — a pattern that works in one SDK and silently misbehaves in the
other is exactly the drift this file exists to stop.

| rule | status | |
| --- | --- | --- |
| `url-route` | implemented | URL or path → low-cardinality route |
| `stack-frames` | implemented | `exception.stacktrace` → `weft.exception.frames` |
| `xpath-mask` | implemented | `target_xpath` → `weft.target_xpath` |
| `sql-table` | implemented | `db.query.text` → `db.collection.name` |

Every builtin is **bounded**: it recognises what it recognises and declines the
rest, rather than guessing. `stack-frames` skips any line that is not
unambiguously a frame and declines outright if that leaves nothing — the input
is arbitrary text from an arbitrary runtime, and guessing at it is how an
exception message ends up back on the wire.

`sql-table` is the case where the bound is not merely prudent but required.
Semconv v1.40.0 says the collection name *"SHOULD NOT be extracted from
`db.query.text` when the database system supports query text with multiple
collections in non-batch operations"* — and Postgres does. Restricting the parse
to statements that reach exactly one collection is what makes extracting anything
at all conformant, so joins, CTEs, subqueries and set operations decline by
design. "Improve it to handle CTEs" is not a small follow-up; it is how you end
up owning a SQL dialect, and it would break the convention rather than serve it.

A rule named in the contract but not implemented is reported as
`unimplemented-rule` drift and its input is **dropped** — the safe direction,
since every derive that exists does so because the raw value is a leak.

`identity` goes on the derive **target**, never the input. The input is dropped,
so by the invariant it cannot be identity-bearing.

## Conformance

`fixtures/spans.json` holds real captured spans from the fixture stack — one per
instrumentation scope — with hand-authored expected output. `fixtures/rules.json`
pins the builtins case by case.

Four runners, each checking the half it implements:

| runner | checks |
| --- | --- |
| `conformance.test.mjs` (here) | reference: wire + identity + invariants |
| `packages/browser/contract.test.mjs` | wire, plus that every attribute the SDK emits is classified |
| `packages/go/contract_test.go` | wire, from a genuinely independent Go implementation |
| `harness/identity.test.mjs` | that the identity projection absorbs legitimate variation and preserves real variation |

A fixture's `table` says which surface it describes — `attributes` (the default),
`resource`, or `event`. The `event` fixtures are the exception cases, and they
route through `applyEvent` so they cannot silently start passing through
`applySpan` and go green for the wrong reason.

Two further runners prove the contract is *wired in*, which is a different claim:
`packages/browser/redact.test.mjs` (no stack needed) and
`harness/redaction.test.mjs` (`make test-e2e`, drives the real panic and asserts
the sink). PRO-73 is the cautionary tale — a complete, tested transform that
redacted nothing, because nothing registered it.

If the reference runner passes and one of the others fails, the contract is fine
and that SDK has drifted. That is the whole diagnostic value of running one
fixture set through more than one runtime — and why the Go implementation is
written rather than translated.

All four need no Docker and no browser; they run in `make test`.

## Three surfaces, one table

A span says things in more than one place, and only one of them is
`span.attributes`.

| entry point | applies to | why it is separate |
| --- | --- | --- |
| `applySpan` | span attributes | |
| `applyEvent` | one span **event**'s attributes | `exception.*` live here, not on the span |
| `applyResource` | resource attributes | no scope, so no overrides |
| `applyStatusDescription` | the span status description | not an attribute at all |

`applyEvent` reads the **same `attributes` table** as `applySpan`. The key
namespace is flat in OTel semconv, so classifying `exception.message` twice would
create exactly the second list this package exists to abolish.

It exists because of the finding that rewrote PRO-64: `RecordError` (Go) and
`recordException` (JS) both call `AddEvent`, so the payload is on an **event**.
A processor projecting `span.attributes` through `applySpan` sees twelve
attributes, none of them `exception.*`, reports clean, and ships all of it.
See [ADR-0005](../../docs/adr/0005-the-exception-surface-is-not-span-attributes.md).

`statusDescription` is a single top-level `keep` | `drop` field rather than a
table: there is one such value per span and one defensible policy for it.

## Editing the contract

Two copies are generated from this file, and neither can rot silently:

```
make contract-sync    # packages/go/contract.json  (//go:embed cannot reach out of its module)
make collector-sync   # the generated block in infra/local-stack/collector.yaml
```

You do not have to remember either. `TestContractCopyMatchesSource` fails until
the Go copy matches, and `make test` runs
`scripts/gen-collector-config.mjs --check`, which fails until the collector block
matches *and* verifies the processor is actually referenced by a pipeline — a
defined-but-unwired processor is valid config that redacts nothing.

## Where it is enforced

Enforced everywhere, by a different mechanism in each place. The mechanism is
forced by each SDK rather than chosen; ADR-0005 has the detail.

| where | seam | covers |
| --- | --- | --- |
| `packages/go` | wraps the trace **API** (`WrapTracerProvider`) | spans, events, links, status |
| `packages/browser` | wraps the **exporter** (`RedactingSpanExporter`) | spans, events, links, status |
| the collector | generated OTTL `keep_keys` | spans, events, status, **resource** |

The collector is **drop-only**: OTTL can delete an attribute but cannot run a
derive builtin, so derived values arrive already computed and raw derive inputs
are deleted rather than transformed. Resource attributes are enforced only there,
because in Go the resource is attached to the SDK provider and never passes
through the API wrapper.
