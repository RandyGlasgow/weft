# Span attribute conventions

Shared vocabulary across the browser SDK, the Go package, and whatever
processes spans downstream.

Follow OpenTelemetry semantic conventions wherever they exist. Define
custom attributes only for concepts OTel has no name for — chiefly the
interaction root and its relationship to child requests.

Pick a prefix and keep it. Changing it later invalidates every stored
trace.

**This is no longer only a document.** That trigger fired in PRO-73:
`packages/contract/contract.json` now classifies every attribute below,
and three runtimes read it. This page explains *what the attributes
mean*; the contract decides *what happens to them*, and the two must
agree — an attribute documented here and unclassified there is silently
dropped once PRO-65 turns default-deny on.

Each attribute carries two independent fields, because "may this reach
the wire" and "is this part of canonical identity" are different
questions — see
[ADR-0004](adr/0004-privacy-and-determinism-are-different-questions.md).
`packages/browser/src/attributes.ts` is the browser SDK's emitted
surface, and its conformance test fails if any of it is unclassified.

## The prefix is `weft.`

Chosen in PRO-61, which needed the first custom attribute. Binding on the
browser SDK, the Go package, and anything downstream.

## The interaction root

| attribute | meaning |
| --- | --- |
| `weft.interaction` | This span is the root of one logical interaction. |
| `weft.interaction.unsettled` | The interaction hit its duration cap instead of going quiet. Its end time is the cap, so its duration is a **floor** and its subtree is whatever had happened by then. |

Absence of a parent already implies "root", but only within a complete trace.
Anything reading a *slice* of a span stream — the harness sink, a downstream
processor — sees parentless spans that are merely spans whose parent has not
arrived yet. `weft.interaction` is the difference between "this is an
interaction" and "I have not received the parent".

The root also carries `event_type`, `target_element`, `target_xpath` and
`url.full`, spelled exactly as
`@opentelemetry/instrumentation-user-interaction` spelled them. We no longer
use that package (ADR-0003), and keeping its names is deliberate: nothing
downstream should have to know that the root changed hands.

`url.full` is the one key whose meaning depends on which span carries it:
on the interaction root it is the **page** the user was on, on a fetch
span it is the request URL. The contract resolves that with an override
keyed by instrumentation scope — the root derives `page.route`, a fetch
span derives `http.route`. A click is not an HTTP request and has no
route, so giving it one would put a lie on the span.

`target_xpath` is identity-bearing, and that is a calculated risk rather
than a settled question: without it every click hashes the same, but an
app whose markup reads `id="order-42"` puts a record id into canonical
identity. PRO-74's cardinality fixture is the guard.

`weft.interaction` is absent from a normally completed interaction's children —
only the root carries it, and exactly one span per interaction should.

## Teardown markers

Both are emitted by `@weft/browser` when the page is torn down while spans
are still open, and both mean "this span was ended by us, not by its own
instrumentation". They are mutually exclusive, and the distinction is the
point — see ADR-0002.

| attribute | meaning | duration |
| --- | --- | --- |
| `weft.abandoned` | The request had no response when the page went away — or, on an interaction root, the interaction still had requests in flight. The user really did leave mid-request. | Exact — how long they waited before giving up. |
| `weft.truncated` | The request had already completed; the span was only waiting out `instrumentation-fetch`'s 300 ms observer window. Nothing was abandoned. | **Upper bound**, overstated by up to 300 ms. |

Counting `weft.truncated` as an abandonment overstates abandonment badly:
in the fixture's three-way fan-out, two of the three spans caught at
teardown are truncated, not abandoned.

Neither sets span status. The request did not fail — the page went away.
Folding those together corrupts error rates.

Both are absent from a normally completed interaction. If either shows up
on ordinary traffic, something is wrong with the teardown path, not with
the app.

An interaction root that had *finished* and was merely waiting out its
settle window is closed normally at teardown and carries neither marker.
Marking it would report an abandonment that did not happen — the same
false positive one level up, and the reason the SDK settles quiescent
interactions before it force-ends anything (ADR-0003).
