# local-stack

Phase one runs here. `make dev`, then http://localhost:16686

**Done when:** a single click in the web fixture produces one connected
tree containing the browser span, the Go handler span, and the query
spans, with correct parent-child relationships.

This later doubles as the getting-started experience, so it is worth
building properly rather than as throwaway spike code.

## What lives here and what does not

Infra is anything that changes only *how* the stack runs. Anything that
changes *expected output* is a fixture — hence the Postgres schema and
seed live in `fixtures/db` and are mounted into the image's init path
from here. Those scripts run only against an empty data directory, so
after editing them: **`make dev-fresh`**.

That is not a convenience wrapper. `make dev` on a stack that was only
stopped — Ctrl-C, a reboot, a closed terminal — restarts the same
postgres container, and the entrypoint skips initdb whenever the data
directory is populated. The edited schema is then silently ignored, with
no error and no warning. The data directory survives because the
postgres *image* declares `VOLUME /var/lib/postgresql/data`; nothing in
`docker-compose.yml` does, which is what makes it easy to miss.
`dev-fresh` runs `make down` (which passes `-v`) first, and that is what
discards the anonymous volume.

`collector.yaml` is no longer pure plumbing. Redaction landed in PRO-64,
and the resolution anticipated here is the one that was taken: the
processing half is **generated from `contract.json`** rather than the
file being split in two. Everything between the `>>> generated` markers
belongs to `scripts/gen-collector-config.mjs`.

    make collector-sync     # after editing packages/contract/contract.json

`make test` fails while the block and the contract disagree, and also
fails if the processor is defined but not referenced by a pipeline — a
valid config that redacts nothing is the failure worth guarding against.

## Two sinks, and why

    sink/spans.jsonl            what the SDKs emitted   (no collector redaction)
    sink/spans-redacted.jsonl   the same spans after it

The first is deliberately unredacted. It is a measurement instrument: if
source-side redaction regressed, the leak has to be *visible* rather than
quietly cleaned up by the collector on its way to the file the harness
reads. The second exists so the collector's own enforcement can be
asserted on separately — without it, "defence in depth" would have one
testable layer and one layer taken on faith.

`harness/redaction.test.mjs` reads both, and proves the collector half by
POSTing a raw span straight to the OTLP endpoint, bypassing every SDK.

Both the `web` and `relay-go` services build from the repo root rather
than their own directories: `web` resolves `@weft/browser` through the
pnpm workspace, and `relay-go` resolves `packages/go` through a `replace`
directive (PRO-64).
