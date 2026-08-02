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
