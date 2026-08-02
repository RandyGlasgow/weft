# Span attribute conventions

Shared vocabulary across the browser SDK, the Go package, and whatever
processes spans downstream.

Follow OpenTelemetry semantic conventions wherever they exist. Define
custom attributes only for concepts OTel has no name for — chiefly the
interaction root and its relationship to child requests.

Pick a prefix and keep it. Changing it later invalidates every stored
trace.

This is a document, not a package. It only becomes shared code if
something needs to import the names at runtime.

## The prefix is `weft.`

Chosen in PRO-61, which needed the first custom attribute. Binding on the
browser SDK, the Go package, and anything downstream.

## Teardown markers

Both are emitted by `@weft/browser` when the page is torn down while spans
are still open, and both mean "this span was ended by us, not by its own
instrumentation". They are mutually exclusive, and the distinction is the
point — see ADR-0002.

| attribute | meaning | duration |
| --- | --- | --- |
| `weft.abandoned` | The request had no response when the page went away. The user really did leave mid-request. | Exact — how long they waited before giving up. |
| `weft.truncated` | The request had already completed; the span was only waiting out `instrumentation-fetch`'s 300 ms observer window. Nothing was abandoned. | **Upper bound**, overstated by up to 300 ms. |

Counting `weft.truncated` as an abandonment overstates abandonment badly:
in the fixture's three-way fan-out, two of the three spans caught at
teardown are truncated, not abandoned.

Neither sets span status. The request did not fail — the page went away.
Folding those together corrupts error rates.

Both are absent from a normally completed interaction. If either shows up
on ordinary traffic, something is wrong with the teardown path, not with
the app.
