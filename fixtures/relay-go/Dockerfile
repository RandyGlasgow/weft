# Multi-stage build for relay-go.
#
# BUILD CONTEXT: the REPO ROOT, not this directory. This changed in PRO-64.
# relay-go now imports github.com/protoworx/weft/packages/go for the contract
# redaction wrapper, resolved through a `replace` directive pointing at
# ../../packages/go — so that directory has to be inside the build context or the
# module does not resolve. Same reason fixtures/web builds from the root. In
# compose:
#
#   relay-go:
#     build:
#       context: ../..
#       dockerfile: fixtures/relay-go/Dockerfile
#
# The context is filtered by the root .dockerignore.
#
# GOWORK=off still holds and still means what it did: go.work is not consulted.
# The replace directive is part of the module definition rather than the
# workspace, so the module still builds in isolation — it just now has a second
# directory in that isolation.
FROM golang:1.25-bookworm AS builder
ENV GOWORK=off CGO_ENABLED=0 GOOS=linux
WORKDIR /src

# The replaced module first: `go mod download` resolves the replace target, so it
# has to be present before that step or the build fails looking for it.
COPY packages/go/ ./packages/go/

# Manifests next, so editing a handler does not invalidate the download layer.
COPY fixtures/relay-go/go.mod fixtures/relay-go/go.sum ./fixtures/relay-go/
WORKDIR /src/fixtures/relay-go
RUN go mod download

# Sources, then the static binary.
COPY fixtures/relay-go/ ./
RUN go build -trimpath -ldflags="-s -w" -o /out/relay-go .

FROM debian:bookworm-slim
# CA certs for any TLS; keep image small.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=builder /out/relay-go /app/relay-go
EXPOSE 8080
ENTRYPOINT ["/app/relay-go"]
