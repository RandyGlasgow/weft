# packages

Tier 1: shipped product. Apache 2.0, published, someone else's dependency.

**Layer rule:** `packages/` must never import from `fixtures/` or `harness/`.
Shipped code cannot depend on the test bench. `make layers` enforces it; the
rule is the same shape as the `ee/` boundary and is enforced by the same
script.

| package    | status                                                       |
| ---------- | ------------------------------------------------------------ |
| `browser`  | stub — real logic still lives in `fixtures/web/src/tracing.ts` |
| `go`       | doc stub — real logic still lives in `fixtures/relay-go`      |
| `node`     | not started                                                  |
| `contract` | not started                                                  |

No build step yet. Packages resolve `main` straight to TypeScript source and
Vite compiles it; publishing is deferred until there is something worth
publishing. The near-term goal is determinism, not distribution.
