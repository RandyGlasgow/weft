.PHONY: dev dev-fresh down logs test test-e2e lint layers tidy contract-sync collector-sync

COMPOSE := docker compose -f infra/local-stack/docker-compose.yml

# The repo root is not itself a Go module, and a workspace pattern has to
# resolve inside one of the modules go.work lists — `go vet ./...` from here
# fails no matter what is in the workspace. So iterate the modules.
GO_MODULES := packages/go fixtures/relay-go

dev:
	$(COMPOSE) up --build

# `dev` on a stack that was only stopped — Ctrl-C, a reboot, a killed terminal —
# restarts the SAME postgres container, and the entrypoint skips initdb whenever
# the data directory is non-empty. So `fixtures/db` does NOT re-apply, and an
# edited schema or seed is silently ignored. Use this when you have touched
# fixtures/db, or when the data has drifted and you want the seeded shape back.
#
# Sub-makes rather than prerequisites, so the order holds under `make -j`.
dev-fresh:
	$(MAKE) down
	$(MAKE) dev

# -v drops the Postgres volume, so fixtures/db is re-applied on the next `dev`.
# The volume is anonymous and declared by the postgres image rather than by
# docker-compose.yml, which is exactly why it is easy to miss: nothing in this
# repo mentions it, and `docker compose down` without -v leaves it behind.
# --remove-orphans clears containers left behind by renamed services.
down:
	$(COMPOSE) down -v --remove-orphans

logs:
	$(COMPOSE) logs -f collector

test:
	@for m in $(GO_MODULES); do (cd $$m && go test ./...) || exit 1; done
	pnpm -r test
	node scripts/gen-collector-config.mjs --check

# End-to-end, and therefore NOT part of `test`: it drives a real browser against
# a running stack and reads the collector's span sink. Bring the stack up first
# with `make dev`.
test-e2e:
	pnpm --filter @weft/harness test:e2e

lint:
	@for m in $(GO_MODULES); do (cd $$m && go vet ./...) || exit 1; done
	pnpm -r lint

# packages/go embeds contract.json, and //go:embed cannot reach outside its own
# module — so packages/go/contract.json is a copy of the source of truth in
# packages/contract. Run this after editing the contract. You do not have to
# remember: TestContractCopyMatchesSource fails until the two match, so `make
# test` tells you, and the copy cannot rot silently.
contract-sync:
	cp packages/contract/contract.json packages/go/contract.json

# The collector enforces the same contract, as a generated OTTL block in
# collector.yaml — per packages/contract/README.md, redaction policy is generated
# from the contract rather than hand-maintained alongside it. Run this after
# editing the contract; `make test` fails while the two disagree, so the block
# cannot rot silently any more than packages/go/contract.json can.
collector-sync:
	node scripts/gen-collector-config.mjs

# Tier boundaries: nothing imports ee/, packages/ never imports the test bench.
layers:
	./scripts/check-layers.sh

tidy:
	@for m in $(GO_MODULES); do (cd $$m && go mod tidy) || exit 1; done
