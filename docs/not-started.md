# Not started

Notes kept for things that have a clear shape but no code. They live here
rather than in an empty directory: a directory with only a README does not
survive a clone cleanly and reads as an invitation to put something in it
before the trigger fires.

## Collector distribution

Possibly never needed. `otel-collector-contrib` plus a config file covers
everything until a custom processor is required.

When it is, two processors matter and they are in tension: scrubbing must
run before anything is persisted, and tail sampling requires buffering
every span in a trace before deciding whether to keep it. That buffer
holds un-scrubbed data.

Add a go.mod and a line in go.work at that point, not before. It would be
a shipped application, so it goes in `apps/` — see the layout note in the
root README.

## Query and replay interface

Jaeger's UI is enough until the SDK produces interaction-scoped traces
that Jaeger cannot render usefully. That gap is the trigger for building
this, and it is also the first real evidence the grouping matters.

Add a package.json and a pnpm-workspace entry at that point. Also an
`apps/` resident: it is a product surface, not a test bench.
