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
keying on name means enumerating routes — unbounded, and PRO-77 is about to
rewrite them anyway.

## Derive rules are named builtins

Never patterns in the JSON. A regex in the contract would have to run under both
JavaScript's engine and Go's RE2, which disagree on lookahead and
backreferences — a pattern that works in one SDK and silently misbehaves in the
other is exactly the drift this file exists to stop.

| rule | status | |
| --- | --- | --- |
| `url-route` | implemented | URL or path → low-cardinality route |
| `sql-table` | **PRO-77** | `db.query.text` → `db.collection.name` |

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

If the reference runner passes and one of the others fails, the contract is fine
and that SDK has drifted. That is the whole diagnostic value of running one
fixture set through more than one runtime — and why the Go implementation is
written rather than translated.

All four need no Docker and no browser; they run in `make test`.

## Editing the contract

`packages/go/contract.json` is a **copy**: `//go:embed` cannot reach outside its
own module. Run `make contract-sync` after editing. You do not have to remember —
`TestContractCopyMatchesSource` fails until the two match.

## Not wired in

Nothing here is registered as a SpanProcessor and emitted spans are unchanged.
PRO-73 ships the mechanism; PRO-65 turns default-deny on, PRO-64 drops
`exception.message`, PRO-77 implements `sql-table`. Each is a registration rather
than a policy decision, because the classification already lives here.

Downstream, collector redaction policy should be generated from this file rather
than hand-maintained alongside it.
