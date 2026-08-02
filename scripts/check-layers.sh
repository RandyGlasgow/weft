#!/usr/bin/env bash
# Layer lint. Two rules, one shape: imports go one direction only.
#
#   1. ee/       — nothing outside ee/ may import from it (licensing).
#   2. packages/ — shipped code may not import from fixtures/ or harness/.
#
# Rule 2 is what keeps the three tiers honest rather than aspirational. A
# package that reaches into the test bench cannot be published, and the day
# that is discovered is the day someone tries to ship it. harness/ importing
# fixtures/ and packages/ is fine — driving them is its whole job.
#
# Grep, not a real import graph: it runs anywhere, has no dependencies, and
# catches the mistake people actually make. Replace it the day it lies.
set -uo pipefail

cd "$(dirname "$0")/.."

SRC=(--include='*.go' --include='*.ts' --include='*.tsx' --include='*.js' --include='*.mjs')
SKIP=(--exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=build)

status=0

# --- Rule 1: ee/ boundary --------------------------------------------------
ee_violations=$(grep -rnE '(from|")[^"]*/ee/' . \
  "${SRC[@]}" "${SKIP[@]}" --exclude-dir=ee --exclude-dir=scripts 2>/dev/null || true)

if [ -n "$ee_violations" ]; then
  echo "ee/ boundary violation — code outside ee/ must not import from it:"
  echo "$ee_violations"
  status=1
else
  echo "ee/ boundary intact"
fi

# --- Rule 2: packages/ must not import the test bench ----------------------
# The rule is about imports that ESCAPE packages/, so the pattern matches the
# three spellings that can actually reach another tier:
#
#   ../fixtures/ , ../harness/   a relative path climbing out
#   weft/fixtures/ ...           a Go module path
#   @weft/fixture... , @weft/harness   a workspace package name
#
# It deliberately does NOT match a bare `fixtures/`. `packages/contract` has its
# own `fixtures/` directory holding the conformance cases, and `./fixtures/x`
# never leaves the package — the earlier pattern flagged it, which is the lint
# lying rather than the code being wrong.
if [ -d packages ]; then
  layer_violations=$(grep -rnE '(from|")[^"]*\.\./(fixtures|harness)/|weft/(fixtures|harness)/|@weft/(fixture|harness)' packages \
    "${SRC[@]}" "${SKIP[@]}" 2>/dev/null || true)

  if [ -n "$layer_violations" ]; then
    echo "layer violation — packages/ must not import from fixtures/ or harness/:"
    echo "$layer_violations"
    status=1
  else
    echo "packages/ free of test-bench imports"
  fi
fi

exit $status
