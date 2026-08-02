# relay-go

Go service fixture: HTTP handlers instrumented with `otelhttp`, database
access instrumented with `otelpgx`. It is the backend half of the interaction
under test, not a product.

**The failure to watch for:** query spans must attach to the request context.
If they float as separate roots, the trace looks fine in isolation and is
useless in aggregate. Every handler passes `r.Context()` into every query call
for exactly this reason.

Schema and seed data live in `fixtures/db` and are applied by the Postgres
image at init. This service only connects (with retry) and reads.

## Where this is going

PRO-76 generalizes this into one chainable relay, instantiated N times by the
compose manifest with `DOWNSTREAM_URL` — or `DB_URL` at the tail of the chain.
That work is what forces `packages/go` to own **outbound** `traceparent`
injection, not just inbound extraction.

The tracing bootstrap in `tracing.go` and the handler/db instrumentation are
the raw material for `packages/go`; today the package is a doc stub and this
fixture holds the working code.

## Deliberate landmine

`/api/patient` panics while holding a synthetic patient record, and the
recovery middleware records the panic on the live server span. The record
reaches `exception.message` and `exception.stacktrace` with nobody having
added a single sensitive attribute on purpose. It is the rehearsal target for
redaction (PRO-64) — keep it.
