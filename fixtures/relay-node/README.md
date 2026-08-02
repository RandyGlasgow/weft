# relay-node

Not started. The Node hop in the polyglot relay chain (PRO-76).

One generic, chainable relay — configured with `DOWNSTREAM_URL`, or `DB_URL`
at the tail — instantiated N times by the compose/scenario manifest. Hop count
is topology, not code, so there is never a `relay_1` / `relay_2` in source.

Its reason to exist is cross-language consistency: a Go relay and a Node relay
must assemble into an identical canonical subtree for the same interaction.

Waits on `packages/node`.
