# @weft/node

Not started. Server-side Node instrumentation, the peer of `packages/go`.

The load-bearing requirement is **outbound** `traceparent` injection, not just
inbound extraction: the seam under test in PRO-76 is relay → relay, and a
service that only extracts context splits the chain into two traces at exactly
the hop being measured.

Add a package.json and a `fixtures/relay-node` consumer at that point, not
before — an empty module is a lie CI has to maintain.
