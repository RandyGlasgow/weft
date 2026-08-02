# Multi-stage build for relay-go.
# Build context is fixtures/relay-go (its own standalone go.mod); the workspace
# go.work is NOT part of this context, and GOWORK=off guarantees the module
# is built in isolation without needing the workspace.
FROM golang:1.25-bookworm AS builder
ENV GOWORK=off CGO_ENABLED=0 GOOS=linux
WORKDIR /src

# Cache dependencies first.
COPY go.mod go.sum ./
RUN go mod download

# Build the static binary.
COPY . .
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
