# Dev container for the web fixture (Vite dev server on :5173).
#
# BUILD CONTEXT: the REPO ROOT, not this directory. fixtures/web depends on
# @weft/browser via workspace:*, so the workspace itself — root manifest,
# pnpm-workspace.yaml, lockfile, and the linked package — has to be inside the
# build or `workspace:*` resolves against nothing. In compose:
#
#   web:
#     build:
#       context: ../..
#       dockerfile: fixtures/web/Dockerfile
#     ports: ["5173:5173"]
#
# The context is filtered by the root .dockerignore.
FROM node:20-alpine

# Enable the repo's pinned pnpm without a separate global install.
RUN corepack enable && corepack prepare pnpm@9.0.0 --activate

WORKDIR /repo

# Manifests first so editing a source file does not invalidate the install
# layer. pnpm needs the workspace file at install time, not just at run time.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY packages/browser/package.json packages/browser/
# packages/contract too, since PRO-64: packages/browser imports it to redact
# spans on the way out. `--filter ...@weft/fixture-web` resolves the dependency
# graph from these manifests, so a package missing here is unresolvable even
# though it is listed as a workspace dependency.
COPY packages/contract/package.json packages/contract/
COPY fixtures/web/package.json fixtures/web/

# `...` selects the fixture plus everything it depends on, so the rest of the
# workspace stays out of the image.
RUN pnpm install --filter @weft/fixture-web...

# Sources. packages/browser comes along because the workspace link is a symlink
# into it and Vite compiles its TypeScript directly — there is no build step.
# packages/contract likewise, and it brings contract.json, which is imported as
# JSON rather than bundled from a build artifact — one file, three runtimes.
COPY packages/browser packages/browser
COPY packages/contract packages/contract
COPY fixtures/web fixtures/web

WORKDIR /repo/fixtures/web

EXPOSE 5173

# --host makes the dev server reachable from outside the container.
CMD ["pnpm", "run", "dev", "--host"]
