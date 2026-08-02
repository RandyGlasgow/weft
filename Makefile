.PHONY: dev down logs test lint layers tidy

COMPOSE := docker compose -f infra/local-stack/docker-compose.yml

# The repo root is not itself a Go module, and a workspace pattern has to
# resolve inside one of the modules go.work lists — `go vet ./...` from here
# fails no matter what is in the workspace. So iterate the modules.
GO_MODULES := packages/go fixtures/relay-go

dev:
	$(COMPOSE) up --build

# -v drops the Postgres volume, so fixtures/db is re-applied on the next `dev`.
# --remove-orphans clears containers left behind by renamed services.
down:
	$(COMPOSE) down -v --remove-orphans

logs:
	$(COMPOSE) logs -f collector

test:
	@for m in $(GO_MODULES); do (cd $$m && go test ./...) || exit 1; done
	pnpm -r test

lint:
	@for m in $(GO_MODULES); do (cd $$m && go vet ./...) || exit 1; done
	pnpm -r lint

# Tier boundaries: nothing imports ee/, packages/ never imports the test bench.
layers:
	./scripts/check-layers.sh

tidy:
	@for m in $(GO_MODULES); do (cd $$m && go mod tidy) || exit 1; done
