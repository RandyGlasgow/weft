# fixtures

Tier 2: the test bench. Never shipped, never published, no product code.
Fixtures exist to be instrumented by `packages/` and driven by `harness/`.

| fixture      | status                                                      |
| ------------ | ----------------------------------------------------------- |
| `web`        | React app that generates realistic interaction fan-outs      |
| `relay-go`   | Go service with database access (generic N-hop relay: PRO-76) |
| `relay-node` | not started (PRO-76)                                        |
| `db`         | schema + idempotent seed                                    |

## What belongs here vs. in infra/

**Changes expected output ⇒ fixture. Changes only how the stack runs ⇒ infra.**

Seed rows and schema determine the shape of the trace under assertion, so they
are a fixture. A stock Postgres image is plumbing, so it is infra.
`collector.yaml` is pure plumbing today and lives in `infra/`; when redaction
lands, its processing half becomes fixture-by-rule — the resolution then is to
generate collector policy from `contract.json`, not to split the file in two.
