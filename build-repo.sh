#!/usr/bin/env bash
set -euo pipefail

# ---------------------------------------------------------------------------
# SUPERSEDED — kept for the record, not for running (PRO-71).
#
# This scaffolds the original apps/ + packages/ layout. The repo has since
# moved to three tiers — packages/ (shipped), fixtures/ (test bench),
# harness/ (driver) — and deliberately has no apps/ directory. Re-running
# this would recreate the layout the restructure removed, so it refuses.
#
# Read it as a description of what the repo was on day one.
# ---------------------------------------------------------------------------

if [ -e packages ] || [ -e fixtures ]; then
  echo "build-repo.sh is superseded by the three-tier layout — see README.md" >&2
  echo "It would recreate apps/, which PRO-71 removed on purpose. Not running." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Monorepo scaffold.
#
# Only creates modules that have real work in them today. apps/collector and
# apps/web get READMEs describing what belongs there, but no go.mod or
# package.json until they exist — an empty module is a lie CI has to maintain.
#
# Run from the root of an empty repo. Safe to re-run; never overwrites.
# ---------------------------------------------------------------------------

NAME="${NAME:-weft}"
MODULE_BASE="${MODULE_BASE:-github.com/protoworx/${NAME}}"
GO_VERSION="${GO_VERSION:-1.24}"

info() { printf '  %s\n' "$1"; }

write() {
  local path="$1"
  mkdir -p "$(dirname "$path")"
  if [ -e "$path" ]; then info "skip   $path"; return 0; fi
  cat > "$path"
  info "create $path"
}

echo "Scaffolding ${NAME} (${MODULE_BASE})"
echo

for d in \
  apps/demo-web/src apps/demo-api apps/collector apps/web \
  packages/browser/src packages/go \
  ee infra/local-stack docs scripts
do
  mkdir -p "$d"
done

# --- root ------------------------------------------------------------------

write "README.md" <<EOF
# ${NAME}

One trace tree per user interaction, spanning browser, backend, and database.

## Layout

    apps/demo-web     React sandbox that generates realistic interactions
    apps/demo-api     Go service with database access
    apps/collector    OTel collector distribution (not started)
    apps/web          Query and replay interface (not started)

    packages/browser  Interaction-scoped tracing SDK (TypeScript)
    packages/go       Handler and database instrumentation (Go)

    ee/               Enterprise-licensed source
    infra/local-stack Runnable environment
    docs/             Documentation and span attribute conventions

## Getting started

    make dev

Jaeger UI at http://localhost:16686

## Licensing

Everything outside \`ee/\` is Apache 2.0. \`ee/\` is separately licensed.
Code outside \`ee/\` must never import from it.
EOF

write "go.work" <<EOF
go ${GO_VERSION}

use (
	./apps/demo-api
	./packages/go
)

// Add ./apps/collector here when it exists.
EOF

write "pnpm-workspace.yaml" <<'EOF'
packages:
  - "apps/demo-web"
  - "packages/browser"

# Add "apps/web" when it exists.
EOF

write "package.json" <<EOF
{
  "name": "${NAME}",
  "private": true,
  "packageManager": "pnpm@9.0.0",
  "scripts": {
    "build": "pnpm -r build",
    "test": "pnpm -r test",
    "typecheck": "pnpm -r typecheck"
  }
}
EOF

write "Makefile" <<'EOF'
.PHONY: dev down logs test lint boundary tidy

dev:
	docker compose -f infra/local-stack/docker-compose.yml up --build

down:
	docker compose -f infra/local-stack/docker-compose.yml down -v

logs:
	docker compose -f infra/local-stack/docker-compose.yml logs -f collector

test:
	go test ./...
	pnpm -r test

lint:
	go vet ./...
	pnpm -r lint

boundary:
	./scripts/check-ee-boundary.sh

tidy:
	cd apps/demo-api && go mod tidy
	cd packages/go && go mod tidy
EOF

write ".gitignore" <<'EOF'
node_modules/
dist/
build/
*.log
.env
.env.local
.DS_Store
coverage/
__debug_bin*
EOF

write "LICENSE" <<'EOF'
Apache License 2.0

Replace with the official text from
https://www.apache.org/licenses/LICENSE-2.0.txt

Covers everything except ee/, which is governed by ee/LICENSE.
EOF

# --- apps/demo-api (phase one, Go) -----------------------------------------

write "apps/demo-api/go.mod" <<EOF
module ${MODULE_BASE}/apps/demo-api

go ${GO_VERSION}
EOF

write "apps/demo-api/main.go" <<'EOF'
// Command demo-api is the backend half of the trace continuity spike.
//
// Handlers should fan out the way real ones do: several queries per
// request, at least one that is deliberately slow. A single fast handler
// proves nothing about whether the trace tree is readable.
package main

func main() {}
EOF

write "apps/demo-api/README.md" <<'EOF'
# demo-api

Go service for the spike. Wants `otelhttp` middleware and `otelpgx` or
`otelsql` for query spans.

**The failure to watch for:** query spans must attach to the request
context. If they float as separate roots, the trace looks fine in
isolation and is useless in aggregate.
EOF

# --- apps/demo-web (phase one, React) --------------------------------------

write "apps/demo-web/package.json" <<EOF
{
  "name": "@${NAME}/demo-web",
  "private": true,
  "version": "0.0.0",
  "type": "module"
}
EOF

write "apps/demo-web/README.md" <<'EOF'
# demo-web

React sandbox for the spike. Needs the OTel browser SDK with fetch/XHR
auto-instrumentation, pointed at the collector.

Include at least one interaction that fires several requests — the whole
point is a fan-out, and a single fetch will not show whether the grouping
problem is real.

**The failure to watch for:** if `traceparent` is stripped anywhere
between here and the backend, you get two valid-looking traces instead of
one broken one. That is much harder to notice than an outright error.
EOF

# --- apps/collector, apps/web (not started) --------------------------------

write "apps/collector/README.md" <<'EOF'
# collector

Not started, and possibly never needed. `otel-collector-contrib` plus a
config file covers everything until a custom processor is required.

When it is, two processors matter and they are in tension: scrubbing must
run before anything is persisted, and tail sampling requires buffering
every span in a trace before deciding whether to keep it. That buffer
holds un-scrubbed data.

Add a go.mod and a line in go.work at that point, not before.
EOF

write "apps/web/README.md" <<'EOF'
# web

Not started. Query and replay interface.

Jaeger's UI is enough until the SDK produces interaction-scoped traces
that Jaeger cannot render usefully. That gap is the trigger for building
this, and it is also the first real evidence the grouping matters.

Add a package.json and a pnpm-workspace entry at that point.
EOF

# --- packages/browser ------------------------------------------------------

write "packages/browser/package.json" <<EOF
{
  "name": "@${NAME}/browser",
  "version": "0.0.0",
  "type": "module",
  "main": "./src/index.ts"
}
EOF

write "packages/browser/src/index.ts" <<'EOF'
/**
 * Interaction-scoped tracing.
 *
 * OpenTelemetry gives you a span per fetch. This gives you a span per
 * interaction: one root opened on user input, held through the resulting
 * request fan-out, closed when the UI settles.
 *
 * "When the UI settles" has no clean answer. Candidate signals: network
 * quiescence, render completion, absence of pending promises. Expect this
 * to be empirical and slightly ugly — that is why it is worth owning.
 */

export {};
EOF

write "packages/browser/README.md" <<'EOF'
# @browser

The differentiating piece. Everything else here is commodity.

Keep the dependency surface small — this ships inside other people's
bundles, and bundle size is a real adoption barrier for a frontend SDK.
EOF

# --- packages/go -----------------------------------------------------------

write "packages/go/go.mod" <<EOF
module ${MODULE_BASE}/packages/go

go ${GO_VERSION}
EOF

write "packages/go/doc.go" <<'EOF'
// Package go provides handler and database instrumentation helpers.
//
// Deliberately light on dependencies: consumers should be able to adopt
// this without inheriting anything the collector needs.
package instrumentation
EOF

write "packages/go/README.md" <<'EOF'
# packages/go

Nested Go module. Release tags carry the module path prefix:

    git tag packages/go/v0.1.0

If this gets external adoption, it is the first candidate to split into
its own repository — Go consumers dislike pulling a monorepo.
EOF

# --- ee --------------------------------------------------------------------

write "ee/LICENSE" <<'EOF'
Commercial license.

Not covered by the Apache 2.0 license at the repository root, and not
open source. Replace with actual terms before publishing.
EOF

write "ee/README.md" <<'EOF'
# ee

Separately licensed — see ./LICENSE.

**Boundary rule:** code outside `ee/` must never import from `ee/`.
Imports go one direction only. `make boundary` enforces it; wire it into
CI before accepting outside contributions. Trivial now, unfixable later.

What belongs here: SSO/SAML, RBAC, audit logging, retention policy
enforcement — things only an organisation needs. An individual engineer
should never hit a paywall.
EOF

# --- infra -----------------------------------------------------------------

write "infra/local-stack/docker-compose.yml" <<'EOF'
services:
  postgres:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: dev
      POSTGRES_DB: demo
    ports:
      - "5432:5432"

  jaeger:
    image: jaegertracing/jaeger:latest
    ports:
      - "16686:16686"

  collector:
    image: otel/opentelemetry-collector-contrib:latest
    command: ["--config=/etc/collector.yaml"]
    volumes:
      - ./collector.yaml:/etc/collector.yaml:ro
    ports:
      - "4317:4317"
      - "4318:4318"
    depends_on:
      - jaeger

  # Add demo-api and demo-web here once they run.
EOF

write "infra/local-stack/collector.yaml" <<'EOF'
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
      http:
        endpoint: 0.0.0.0:4318
        # The browser posts cross-origin. Without this, frontend spans
        # never arrive and the trace silently breaks in half.
        cors:
          allowed_origins:
            - "http://localhost:*"

processors:
  batch:

exporters:
  otlp/jaeger:
    endpoint: jaeger:4317
    tls:
      insecure: true

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlp/jaeger]
EOF

write "infra/local-stack/README.md" <<'EOF'
# local-stack

Phase one runs here. `make dev`, then http://localhost:16686

**Done when:** a single click in demo-web produces one connected tree
containing the browser span, the Go handler span, and the query spans,
with correct parent-child relationships.

This later doubles as the getting-started experience, so it is worth
building properly rather than as throwaway spike code.
EOF

# --- docs ------------------------------------------------------------------

write "docs/attributes.md" <<'EOF'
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
EOF

write "docs/README.md" <<'EOF'
# docs

For a bottom-up project, documentation is distribution. An engineer who
cannot get a trace on screen in ten minutes does not come back.
EOF

# --- scripts ---------------------------------------------------------------

write "scripts/check-ee-boundary.sh" <<'EOF'
#!/usr/bin/env bash
# Fails if anything outside ee/ imports from ee/.
set -uo pipefail

violations=$(grep -rn --include='*.go' --include='*.ts' --include='*.tsx' \
  -E '(from|")[^"]*/ee/' . \
  --exclude-dir=ee --exclude-dir=node_modules \
  --exclude-dir=.git --exclude-dir=scripts 2>/dev/null || true)

if [ -n "$violations" ]; then
  echo "ee/ boundary violation — code outside ee/ must not import from it:"
  echo "$violations"
  exit 1
fi

echo "ee/ boundary intact"
EOF
chmod +x scripts/check-ee-boundary.sh

echo
echo "Done. Next:"
echo "  1. Replace LICENSE with the official Apache 2.0 text"
echo "  2. make dev"
