#!/usr/bin/env bash
# Fails when a documented version pin is behind the latest release (#80).
#
# Run from the repository root: bash .github/scripts/pin_check.sh
# The Pin check workflow runs it weekly and on pull requests that change a pin.
#
# Pins, read from the files as they are, never hard-coded here:
#   - core: every `binary-version: X.Y.Z` in README.md and examples/, and in action.yml the
#     binary-version input's default and the "e.g. X.Y.Z" / "tested X.Y.Z" in its description.
#   - Action: every `BudgetGate/soroban-budget-action@vX.Y.Z` in README.md and examples/.
#
# Compared with:
#   - core: the latest release of BudgetGate/soroban-budget-core. A newer core release is a real
#     hit: the pins should move to it.
#   - Action: the newest vX.Y.Z tag of this repository, not package.json. package.json moves when a
#     release is prepared, but the pins can only move once the maintainer has pushed the tag, so
#     comparing with the tag keeps the check quiet between a core release and the next Action
#     release.
#
# The GitHub API is called without a token: the release data is public, and no token is ever put
# in these calls. Unauthenticated calls are rate limited per runner IP; when one fails, the run
# fails with an "API error" line, never as a stale pin. Conditional requests (If-None-Match) are not
# used.
#
# Exit codes: 0 all pins current, 1 a pin is stale, 2 the API could not be read.
# PIN_CHECK_API, PIN_CHECK_CORE_REPO and PIN_CHECK_ACTION_REPO change what is called, for tests.
set -euo pipefail

API="${PIN_CHECK_API:-https://api.github.com}"
CORE_REPO="${PIN_CHECK_CORE_REPO:-BudgetGate/soroban-budget-core}"
ACTION_REPO="${PIN_CHECK_ACTION_REPO:-BudgetGate/soroban-budget-action}"

api_error() {
  echo "::error::API error: $1. This is not a stale pin; re-run the workflow later."
  exit 2
}

fetch() {
  curl -fsSL --max-time 30 -H 'Accept: application/vnd.github+json' "$API/$1" 2>/dev/null || return 1
}

# latest_core sets CORE_LATEST to the latest core release as X.Y.Z. It sets a variable instead of
# printing, so api_error runs in this shell and its message reaches the log.
latest_core() {
  local body tag
  body="$(fetch "repos/$CORE_REPO/releases/latest")" || api_error "could not read the latest release of $CORE_REPO"
  tag="$(printf '%s' "$body" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v\{0,1\}\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)".*/\1/p' | head -n 1)"
  [ -n "$tag" ] || api_error "the latest release of $CORE_REPO has no vX.Y.Z tag_name"
  CORE_LATEST="$tag"
}

# latest_action sets ACTION_LATEST to the newest vX.Y.Z tag of the Action as X.Y.Z.
latest_action() {
  local body tag
  body="$(fetch "repos/$ACTION_REPO/tags?per_page=100")" || api_error "could not read the tags of $ACTION_REPO"
  tag="$(printf '%s' "$body" | grep -o '"name"[[:space:]]*:[[:space:]]*"v[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*"' \
    | sed 's/.*"v\([0-9.]*\)"/\1/' | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1 || true)"
  [ -n "$tag" ] || api_error "$ACTION_REPO has no vX.Y.Z tag"
  ACTION_LATEST="$tag"
}

# pins prints "file<TAB>line<TAB>version" for every pin of one kind.
core_pins() {
  local files=(README.md)
  while IFS= read -r f; do files+=("$f"); done < <(find examples -type f \( -name '*.yml' -o -name '*.yaml' -o -name '*.md' \) | LC_ALL=C sort)
  for f in "${files[@]}"; do
    awk -v f="$f" '{
      while (match($0, /binary-version:[ \t]*["\047]?[0-9]+\.[0-9]+\.[0-9]+/)) {
        s = substr($0, RSTART, RLENGTH); sub(/.*[^0-9.]/, "", s)
        print f "\t" NR "\t" s
        $0 = substr($0, RSTART + RLENGTH)
      }
    }' "$f"
  done
  # In action.yml, only inside the binary-version input: its default and the versions its
  # description names as the example and the tested one.
  awk '
    /^  [a-z-]+:[ \t]*$/ { inside = ($1 == "binary-version:") }
    inside {
      line = $0
      while (match(line, /(e\.g\. |tested |default:[ \t]*["\047]?)[0-9]+\.[0-9]+\.[0-9]+/)) {
        s = substr(line, RSTART, RLENGTH); sub(/.*[^0-9.]/, "", s)
        print "action.yml\t" NR "\t" s
        line = substr(line, RSTART + RLENGTH)
      }
    }' action.yml
}

action_pins() {
  local files=(README.md)
  while IFS= read -r f; do files+=("$f"); done < <(find examples -type f | LC_ALL=C sort)
  for f in "${files[@]}"; do
    awk -v f="$f" '{
      while (match($0, /BudgetGate\/soroban-budget-action@v[0-9]+\.[0-9]+\.[0-9]+/)) {
        s = substr($0, RSTART, RLENGTH); sub(/.*@v/, "", s)
        print f "\t" NR "\t" s
        $0 = substr($0, RSTART + RLENGTH)
      }
    }' "$f"
  done
}

latest_core
latest_action
core_latest="$CORE_LATEST"
action_latest="$ACTION_LATEST"
echo "Latest core release: v$core_latest ($CORE_REPO). Newest Action tag: v$action_latest ($ACTION_REPO)."

stale=0
checked=0
check() {
  local latest="$1" what="$2"
  while IFS=$'\t' read -r file line version; do
    [ -n "$file" ] || continue
    checked=$((checked + 1))
    if [ "$version" != "$latest" ]; then
      echo "::error file=$file,line=$line::$file:$line pins $what$version, but the latest is $latest."
      stale=$((stale + 1))
    fi
  done
}
check "$core_latest" "core " < <(core_pins)
check "$action_latest" "the Action at v" < <(action_pins)

if [ "$checked" -eq 0 ]; then
  echo "::error::No pins found; the patterns in .github/scripts/pin_check.sh no longer match the files."
  exit 1
fi
if [ "$stale" -gt 0 ]; then
  echo "$stale of $checked pins are behind the latest release."
  exit 1
fi
echo "All $checked pins are current."
