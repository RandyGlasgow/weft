# ADR-0006: The bound on the SQL parse is the convention, not caution

Status: accepted (PRO-77)

## Context

PRO-68 decided span naming belongs at the instrumentation layer rather than the
UI, on the grounds that a canonicalizer keying on `{spanName, identity attrs}`
cannot tell `SELECT accounts` from `SELECT sessions` when every query span is
named `SELECT` and carries no table. PRO-73 then classified `db.query.text` as
`derive → db.collection.name` with `rule: "sql-table"` and left the builtin
unimplemented, so the raw statement was dropped and nothing replaced it.

Measured on a live run before this landed: **all 19 query spans in a captured
interaction hashed identically.** Every identity attribute on them —
`db.system.name`, `db.namespace`, `db.operation.name`, `user.name` — was
constant. The canonical form encoded only *how many* queries ran, not which. A
rewritten data layer would have kept the golden green.

The ticket specified the mechanism as a `SpanProcessor` (`OnStart`). That was
already known wrong before implementation, for the reasons ADR-0005 records: Go
has no processor seam for setting attributes from other attributes. The work
landed instead as a rule inside the API wrapper `packages/go/redact.go` already
registers, which is where `db.query.text` first becomes visible.

Two further assumptions in the ticket turned out to be wrong against a live
stack, and both changed the design.

## Decision

**The parse is bounded to statements reaching exactly one collection, because
the convention requires it — not merely because bounded parsers are prudent.**
Semconv v1.40.0 on `db.collection.name`: *"The collection name SHOULD NOT be
extracted from `db.query.text` when the database system supports query text with
multiple collections in non-batch operations."* Postgres does. So restricting the
parse to single-collection statements is what makes extracting anything at all
conformant. Joins, CTEs, subqueries, set operations and multi-statement text
decline; the attribute is omitted and the span name is left alone.

This reframes the ceiling PRO-77 already anticipated. "Improve the parser to
handle CTEs" is not a small follow-up that never gets prioritised — it is a
change that would break the convention rather than serve it.

**The table is captured verbatim, with no case normalisation.** Semconv again:
*"It is RECOMMENDED to capture the value as provided by the application without
attempting to do any case normalization."* Folding unquoted names to lowercase
would match Postgres's own identifier resolution and misreport every engine that
does not fold. Determinism does not need it: the same code emits the same
statement text on every run. Schema qualification is preserved for the same
reason — semconv's own examples are `public.users` and `customers`, and dropping
the prefix would collapse `public.orders` and `audit.orders`.

**The span name is appended to, never rebuilt.** The ticket specified `<OP>
<table>`, which is also semconv's canonical shape. Measured against a live run,
that is wrong here: `otelpgx` defaults `prefixQuerySpanName` to true, so the real
names are `query SELECT` (155 spans) and `prepare SELECT` (34), not the bare
`SELECT` the ticket assumed. Rebuilding both as `SELECT orders` collapses them to
one string — and a prepare span already carries an identity set byte-identical to
a query span's, so its **name is the only thing** telling the canonicalizer they
are different work. Rebuilding would have closed one blindness by opening a wider
one. Appending adds information and never overrides what the instrumentation
chose:

```
query SELECT    ->  query SELECT orders
prepare SELECT  ->  prepare SELECT orders
query SELECT    ->  query SELECT            (SELECT pg_sleep(0.5) — declined)
copy_from orders -> copy_from orders        (otelpgx set the attribute itself)
```

**`db.namespace` leaves the identity set.** ADR-0005 ratified it as
identity-bearing and asked this issue to revisit once `db.collection.name`
existed. Revisited and overruled, for the reason that already put
`server.address` and `url.scheme` outside identity: it is deployment-specific. A
production database is not called `demo`, so keeping it in identity makes the
golden fail on a difference that is not one. It also discriminated nothing —
constant across all 189 otelpgx spans in the measured run. It stays `keep`: still
on the wire, still useful when reading a trace by hand.

**Safety lives in the tokenizer, not the grammar.** Single-quoted literal
contents are discarded and never become tokens. `db.collection.name` is `keep`
**and** identity-bearing, so a scanner that tokenized literals would put
user-supplied strings on the wire and into canonical identity — the exact leak
`db.query.text` is dropped for, reappearing through the attribute built to
replace it.

## Consequences

- **The blindness persists for multi-table queries, by design.** Two spans
  running structurally different joins remain identical in canonical form.
  `harness/identity.test.mjs` asserts this rather than describing it, so if the
  parse ever grows reach, that is a decision someone makes on purpose.
- **The doubled-quote escape is deliberately not tracked, and that is measured.**
  Because literal contents are discarded, reading `'a''b'` as two literals
  consumes exactly the same span of text as reading it as one — quotes come in
  pairs, so what is left outside them is identical either way. A differential
  fuzz against a variant that did track it found **zero disagreements over
  240,000 generated statements**. The obvious-looking branch is one no fixture
  could ever hold down, so neither implementation carries it.
- **Every guard is held down by a planted mutation.** 24 mutations across both
  implementations and the naming rule; all 24 fail a test. Three were silent on
  the first pass and each was a fixture that looked right and discriminated
  nothing: a multi-statement case already declined by the subquery rule, a
  literal-leak case whose real `FROM` came first, and the doubled-quote branch
  above. Fixture prose now records which shapes do *not* work and why.
- **The collector still cannot compute this.** It is drop-only: OTTL deletes
  attributes but cannot run a derive builtin, so `db.collection.name` arrives
  already computed from an SDK or not at all. A service not running our SDK has
  its `db.query.text` deleted rather than parsed. Unchanged from ADR-0005, now
  with a fourth builtin behind it.
- **`db.namespace` is the first attribute to move between identity states.** The
  contract note records both the original ratification and the overrule, because
  the reasoning — "load-bearing until something better exists" — is a pattern
  that will recur.

## Not settled here

**Whether the parse should recognise `ONLY`.** `SELECT * FROM ONLY orders`
reports `only` as the collection. It is identifier-shaped so the guard passes, it
is stable rather than a leak, and no fixture emits it. Left alone rather than
adding a keyword list that would then need to agree across two implementations.

**Multi-table statements have no fallback.** They could emit a sorted, bounded
set of collection names, which would restore discriminating power for exactly the
queries this ADR gives up on. That is a different attribute with a different
cardinality argument, and semconv has no key for it.

**`db.system.name`, `db.operation.name` and `user.name` are still constant.**
After this change `db.collection.name` is the only attribute discriminating query
spans at all. Whether the other three earn their place in the identity set is the
same question this ADR just answered for `db.namespace`, and nobody has asked it
of them.

**The naming rule runs at `Start` only.** `otelpgx` sets `db.query.text` at span
start on every path that has one, so nothing instrumented here needs more. Doing
it at `SetAttributes` too would mean carrying the current name as mutable state
on every span — the trace API has no getter for it and spans must stay safe for
concurrent use. Instrumentation that sets query text after start gets the
attribute and keeps its original name.
