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

`collector.yaml` is pure plumbing today, so it is infra. When redaction
lands, its processing half becomes fixture-by-rule; the resolution then
is to generate collector policy from `contract.json`, not to split this
file in two.

The `web` service builds from the repo root rather than its own
directory, because it resolves `@weft/browser` through the pnpm
workspace.
