# packages/go

Nested Go module.

## What is here now

`contract.go` — the Go implementation of the span contract (PRO-73). A
genuinely independent second implementation, not a translation and not
generated: TypeScript and Go disagree about URL parsing, regex dialects and map
ordering, and each disagreement is somewhere the two SDKs could silently
canonicalize differently. `contract_test.go` runs the same fixture files as
`packages/contract`'s reference runner — the same bytes on disk — so a
disagreement surfaces here rather than as unexplained non-determinism in the
harness three issues later.

`contract.json` is a **copy** of `packages/contract/contract.json`; `//go:embed`
cannot reach outside its own module. `make contract-sync` re-syncs it, and
`TestContractCopyMatchesSource` fails the build while the two differ, so the
duplicate cannot rot silently.

Nothing is registered as a `SpanProcessor` yet — PRO-73 ships the mechanism,
PRO-65 turns it on. The handler and database instrumentation still lives in
`fixtures/relay-go`.

## Release

Release tags carry the module path prefix:

    git tag packages/go/v0.1.0

If this gets external adoption, it is the first candidate to split into
its own repository — Go consumers dislike pulling a monorepo.
