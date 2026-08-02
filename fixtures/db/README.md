# fixtures/db

Schema and seed for the relay fixtures. Applied by mounting this directory at
`/docker-entrypoint-initdb.d` in the Postgres service — the image runs `.sql`
files in lexical order against a fresh data directory, before the server opens
to the network. Non-`.sql` files (this README) are ignored.

**Editing these files does not take effect on the next `make dev`.** The init
path runs only against an *empty* data directory, and while the compose file
declares no named volume, the Postgres image declares an anonymous one for
`PGDATA` that compose carries forward when it recreates the container. Run
`make down` first — that target passes `-v`, which drops the volume — then
`make dev`.

The `WHERE NOT EXISTS` guards cover the other case: applying these by hand
against a database that already has rows.

## Why not seed from the Go service

`relay-go` used to create the schema and insert these rows at startup, through
the same `otelpgx`-traced pool it serves requests with. Those startup queries
had no span on their context, so each one exported as its own **root span** —
half a dozen stray roots per boot, in the same service as the traces under
test. Seeding from the image's init path removes them: nothing the harness
collects comes from setup.

`relay-go` still retries its initial connection, which is what makes waiting
for Postgres work; it just no longer owns the data.
