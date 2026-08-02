# packages

Tier 1: shipped product. Apache 2.0, published, someone else's dependency.

**Layer rule:** `packages/` must never import from `fixtures/` or `harness/`.
Shipped code cannot depend on the test bench. `make layers` enforces it; the
rule is the same shape as the `ee/` boundary and is enforced by the same
script.

| package    | status                                                  |
| ---------- | ------------------------------------------------------- |
| `browser`  | real — `initTracing`, consumed by `fixtures/web`         |
| `go`       | contract reader only; instrumentation still in `fixtures/relay-go` |
| `node`     | not started                                             |
| `contract` | real — `contract.json` + conformance fixtures (PRO-73)  |

No build step yet. Packages resolve `main` straight to TypeScript source and
Vite compiles it; publishing is deferred until there is something worth
publishing. The near-term goal is determinism, not distribution. Node strips
types natively, so the `.mjs` test runners import `.ts` sources directly and the
no-build-gate property survives.

`contract` is the odd one: every other package is a runtime, and it is a
document three runtimes read. `go` embeds a **copy** of it, because `//go:embed`
cannot reach outside its own module — `make contract-sync`, enforced by a test
that fails while the two differ.
