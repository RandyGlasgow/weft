# @weft/contract

Not started. One codegen-free source of truth — `contract.json` — that all
three SDKs (browser, go, node) read, plus the conformance suite that proves
each one honours it. Lands in PRO-73.

Codegen-free is the point: a JSON document three runtimes parse at build or
test time, not a schema compiler with three backends to keep in step.

Downstream, collector redaction policy should be generated from this file
rather than hand-maintained alongside it.
