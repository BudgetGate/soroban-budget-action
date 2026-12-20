#!/usr/bin/env bash
# Runs the checks CI runs on every pull request, in the dev container or anywhere with the same
# tools (#191): lint, build, the dist/ comparison, the tests and the file checks. Reads no secrets
# and needs no network except for core_contract.mjs, which downloads the core release named in the
# README (skip it with --offline).
#
#   scripts/devcontainer-check.sh [--offline]
set -euo pipefail
cd "$(dirname "$0")/.."

offline=false
[[ "${1:-}" == "--offline" ]] && offline=true

step() { printf '\n== %s\n' "$*"; }

step "tool versions"
node --version
npm --version
for tool in rustc cargo stellar jq shellcheck; do
  if command -v "$tool" >/dev/null; then printf '%s: %s\n' "$tool" "$("$tool" --version | head -n 1)"; else printf '%s: not installed\n' "$tool"; fi
done

step "npm ci"
npm ci

step "lint"
npm run lint

step "build, then compare dist/ with the commit"
npm run build
if [[ -n "$(git status --porcelain -- dist)" ]]; then
  git status --porcelain -- dist
  echo "dist/ differs from the commit: commit all of dist/ with the src/ change (CONTRIBUTING.md)." >&2
  exit 1
fi

step "tests"
npm test

step "file checks"
python3 .github/scripts/check_files.py
python3 -m unittest discover .github/scripts

if command -v shellcheck >/dev/null; then
  step "shellcheck"
  shellcheck scripts/*.sh
  # examples/build-fixture.sh has one warning on main (SC2034, an unused variable); errors only.
  shellcheck --severity=error examples/*.sh
fi

if [[ "$offline" == false ]]; then
  step "core contract"
  node .github/scripts/core_contract.mjs
fi

step "all checks passed"
