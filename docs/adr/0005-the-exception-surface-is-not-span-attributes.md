# ADR-0005: The exception surface is not span attributes, and the two SDKs need different seams

Status: accepted (PRO-64, PRO-65)

## Context

PRO-64 exists because a recovered panic in `fixtures/relay-go` puts a full
synthetic patient record — name, SSN, DOB, diagnosis — onto a span while the
client receives a clean `{"error":"internal error"}`. No sensitive attribute is
set on purpose. It is invisible until something throws while holding real data.

ADR-0004 left this as "a registration rather than a policy decision": the
contract already classified `exception.message` as `drop`, so PRO-64 and PRO-65
were both scoped as *"the same one-line `SpanProcessor` registration"*.

Measured against the live stack, that plan redacts nothing.

**`exception.*` are not span attributes.** `RecordError` in Go and
`recordException` in JS both call `AddEvent`, so the payload is on an **event**
named `exception`. The leaking span carries twelve span attributes and not one
of them is `exception.*`. A processor projecting `span.attributes` through
`applySpan` runs, finds nothing to do, reports clean, and ships every byte.

Two more things surfaced with it:

- **The status description is a second, unlisted vector.** `recoverAndRecord`
  calls `RecordError(err)` *and* `SetStatus(codes.Error, err.Error())`. Redacting
  only the event still puts the record on the wire. It is currently masked in
  this fixture because `otelhttp` overwrites the description from the HTTP status
  after the handler returns (`handler.go:193`) — an accident of middleware
  ordering, not a defence. `otelpgx` spans in the same sink do carry a status
  message.
- **`exception.stacktrace` was `drop`, and PRO-64 owned that decision.** Measured
  raw: 2048 bytes over 15 frames carrying build paths, exact dependency versions
  (`otelhttp@v0.69.0`, `sdk@v1.44.0`) and Go's hex frame-argument words. Without
  frames you know an error's type but not where it happened, which is most of
  what makes "we don't store exception messages" a differentiator rather than a
  data loss.

## Decision

**Redaction happens at a different seam in each runtime, because each SDK
permits a different one.** This is a property of the SDKs, not a preference.

**Go wraps the trace API** (`packages/go/redact.go`). No processor-layer seam
exists:

- `OnStart` gets a `ReadWriteSpan`, but runs before the event exists, and
  `trace.Span` cannot remove an event that arrives later.
- `OnEnd` gets a `ReadOnlySpan`. `sdk/trace/span.go` builds one
  `snap := s.snapshot()` and hands the same value to every processor; its fields
  are unexported and `Events()` returns a copy.
- Wrapping the exporter is impossible: `ReadOnlySpan` carries an unexported
  `private()` method, so no substitute can be constructed outside the SDK.

`embedded.Span` / `embedded.Tracer` / `embedded.TracerProvider` exist precisely
so the API can be implemented from outside, and that is the seam used. It
intercepts `Start`, `SetAttributes`, `AddEvent`, `RecordError`, `AddLink` and
`SetStatus` before the SDK records anything.

**The browser wraps the exporter** (`packages/browser/src/redact.ts`). JS's
`ReadableSpan` is a purely structural interface with no guard, so a substituted
plain object satisfies it completely: nothing is mutated and the redacted copy is
the only thing that can reach the network. Mutating the live span in `onEnd` also
works — `Span._end()` passes `this` — but `readonly` is the API saying not to,
and the two processors ahead of the exporter read spans to decide when an
interaction has settled, so mutating would make registration order load-bearing.

**`RecordError` is rebuilt, never delegated.** The Go SDK's `RecordError`
assembles the exception attributes internally and calls its own unexported
`addEvent`, which does not pass through the wrapper's `AddEvent`. Delegating
redacts nothing. `packages/go/redact_test.go` uses a fake that panics if the
wrapper ever delegates, because this single line makes every other assertion in
the file vacuous.

**Three consequences for the contract:**

- `applyEvent` / `ApplyEvent` exist and read the **same `attributes` table**. The
  key namespace is flat in OTel semconv — `exception.message` means the same
  thing wherever written — so a second table would be exactly the second list the
  contract abolishes. Event *names* are untouched: an `exception` event stripped
  to its type still tells you something threw.
- `statusDescription` is a single top-level field, `keep` or `drop`. Not an
  attribute, so it has no home in the tables; one field rather than a table
  because there is one such value per span and one defensible policy for it.
- `exception.stacktrace` becomes `derive` → `weft.exception.frames` via a new
  bounded `stack-frames` builtin. It keeps function names and `basename:line`
  and drops file paths, argument words and the goroutine header. In Go a function
  name contains its package import path, so package identity survives even though
  versions do not — inherent in keeping function names at all.

**PRO-65's two open disagreements are settled**, both in the direction ADR-0004
named but did not design:

- `target_xpath` derives to `weft.target_xpath` via `xpath-mask`, which masks
  id-shaped components inside quoted attribute values and leaves structure alone.
  `//*[@id="order-42"]` becomes `//*[@id="order-{id}"]`. This was simultaneously a
  privacy fix and a determinism fix: that id changed every run, so no golden
  forest could ever have matched it.
- `db.namespace` and `user.name` are **ratified as kept** rather than inherited
  silently. Both are infrastructure disclosure rather than user data, and
  `db.namespace` is load-bearing for identity until PRO-77 lands
  `db.collection.name`.

  > **Superseded in part by ADR-0006.** PRO-77 landed `db.collection.name` and
  > revisited this as it was asked to. `db.namespace` is still **kept**, but it
  > is no longer **identity-bearing**: it is deployment-specific, and it was
  > constant across every span in the measured run. The `user.name` ratification
  > stands.

**The collector is a drop-only enforcement, generated from the contract.**
`scripts/gen-collector-config.mjs` emits a `keep_keys` allowlist per context.
OTTL can delete an attribute but cannot run a derive builtin, so derived values
arrive already computed and raw derive inputs are deleted rather than
transformed. Resource attributes are enforced **only** here — in Go the resource
is attached to the SDK provider and never passes through the API wrapper, so
doing it in the SDKs would cover one runtime and not the other.

## Consequences

- **`packages/go` is no longer contract-reader-only.** It gained the OpenTelemetry
  **API** as a dependency — not the SDK, so the wrapper composes with any
  provider and is tested against a fake with no SDK import. `fixtures/relay-go`
  now builds from the repo root with a `replace` directive, the same way
  `fixtures/web` already did.
- **Everything a Go span says passes through one file.** A bug in `redact.go` is a
  bug in every span. That is the cost of the only available seam.
- **The sink is deliberately not redacted by the collector.** `traces/sink`
  records what the SDKs actually emitted, so a source-side regression is visible
  rather than covered for. A second pipeline, `traces/sink-redacted`, exports the
  collector's output so each layer can be asserted on separately — otherwise
  "defence in depth" would have one testable layer.
- **The e2e gate was verified red, not just green.** Unregistering the Go wrapper
  and re-running turns five assertions red including the full payload. It also
  showed the status-description assertion staying green with redaction off,
  because `otelhttp` masks it — recorded in the test rather than left to look
  like coverage.
- **Two silent mutations were found and closed.** Deleting `stack-frames`'
  no-space-in-name guard passed every fixture until one was added where a message
  line is *also* followed by a tab-indented line. And the collector gate's
  pipeline check did not catch an unwired processor, because its scan window ran
  past the pipeline's end into the next one.
- The harness reads routes now, not URLs: `url.full` no longer leaves the
  browser. `abandonment.test.mjs` and `interaction-root.test.mjs` were updated,
  and the latter now asserts the raw `target_xpath` is *absent*.

## Not settled here

**The contract cannot classify an array-valued attribute.** `AttrValue` is
`string | number | boolean`; OTel's `Attributes` also allows arrays. The mismatch
is currently safe in one direction only — `keep` returns the value untouched and
every derive builtin type-checks and declines what it does not recognise — but
there is no way to say "this key is an array of strings and here is what to do
with it". Nothing we emit today is an array.

**`error_mode: ignore` on the collector's transform.** The generated statements
are total functions, so it should never fire. Propagating would turn a redaction
bug into data loss plus a receiver retry loop. Neither answer is obviously right
for a processor whose job is privacy.

**The collector gives privacy without normalisation.** A service not running one
of our SDKs has its `url.full` deleted rather than turned into an `http.route`.
Safe, and it means third-party services lose route information entirely. Whether
the derive builtins should be reimplemented as OTTL — a fourth implementation to
keep in agreement — is open, and the reason it was not done here.

**`xpath-mask` has a stated ceiling.** An app whose ids are entirely record
identifiers (`id="42"`, no stable name part) masks to `id="{id}"` and every such
button becomes indistinguishable. PRO-74's cardinality fixture measures whether a
given app has fallen into that case; it detects, it does not fix.

**Whether `weft.exception.frames` should be identity-bearing.** It is `false`
today because frames move with any edit to any file in the path. That makes an
exception's *location* invisible to the determinism gate — a run that throws in a
different place canonicalizes identically to one that does not, as long as both
throw the same type.
