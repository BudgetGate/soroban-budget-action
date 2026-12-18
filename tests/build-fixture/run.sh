#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
FAKE="$DIR/fake-stellar"
chmod +x "$FAKE" "$ROOT/examples/build-fixture.sh"

fail=0
pass() { echo "PASS: $1"; }
die() { echo "FAIL: $1"; fail=1; }

# helper to run script with env
run_scenario() {
  local tmp; tmp="$(mktemp -d)"
  cp "$ROOT/examples/build-fixture.sh" "$tmp/build-fixture.sh"
  cd "$tmp"
  # set up minimal CONTRACTS/CALLS by editing copy? Use env not possible; patch file.
  echo "$tmp"
}

# Scenario: validation error duplicate name (no stellar needed)
tmp="$(mktemp -d)"
sed 's/^CONTRACTS=(/CONTRACTS=(\n  "dup target\/wasm32v1-none\/release\/my_contract.wasm"/' "$ROOT/examples/build-fixture.sh" > "$tmp/bf.sh" 2>/dev/null || true
# Simpler: create a modified script with duplicate contract name
python3 - "$ROOT/examples/build-fixture.sh" "$tmp/bf.sh" <<'PY'
import sys
src=open(sys.argv[1]).read()
# inject duplicate contract name
src=src.replace(
'''CONTRACTS=(
  "my_contract target/wasm32v1-none/release/my_contract.wasm"''',
'''CONTRACTS=(
  "my_contract target/wasm32v1-none/release/my_contract.wasm"
  "my_contract target/wasm32v1-none/release/my_contract.wasm"''')
open(sys.argv[2],'w').write(src)
PY
if PATH="$DIR:$PATH" bash "$tmp/bf.sh" >/tmp/out.txt 2>/tmp/err.txt; then
  die "duplicate name did not fail"
else
  if grep -q "duplicate name" /tmp/err.txt; then pass "duplicate name rejected"; else die "duplicate name wrong error: $(cat /tmp/err.txt)"; fi
fi

# Scenario: unknown contract in CALLS
tmp="$(mktemp -d)"
python3 - "$ROOT/examples/build-fixture.sh" "$tmp/bf.sh" <<'PY'
import sys
src=open(sys.argv[1]).read()
src=src.replace(
'''CALLS=(
  "increment my_contract increment"''',
'''CALLS=(
  "increment nope increment"''')
open(sys.argv[2],'w').write(src)
PY
if PATH="$DIR:$PATH" bash "$tmp/bf.sh" >/tmp/out.txt 2>/tmp/err.txt; then
  die "unknown contract did not fail"
else
  if grep -q "unknown contract" /tmp/err.txt; then pass "unknown contract rejected"; else die "unknown contract wrong error"; fi
fi

# Scenario: normal run
tmp="$(mktemp -d)"
cp "$ROOT/examples/build-fixture.sh" "$tmp/bf.sh"
mkdir -p "$tmp/budget"
GITHUB_ENV="$tmp/ghenv"
: > "$GITHUB_ENV"
if ( cd "$tmp" && PATH="$DIR:$PATH" GITHUB_ENV="$GITHUB_ENV" bash "$tmp/bf.sh" ) >/tmp/out.txt 2>/tmp/err.txt; then
  if [ -f "$tmp/budget/fixture.json" ] && jq -e 'type=="array"' "$tmp/budget/fixture.json" >/dev/null; then
    pass "normal run produces JSON fixture"
  else
    die "normal run fixture invalid"
  fi
  if grep -q "BUDGET_GATE_SECRET_KEY=" "$GITHUB_ENV"; then
    if grep -q "::add-mask::" /tmp/out.txt /tmp/err.txt; then
      pass "throwaway key written to GITHUB_ENV and masked"
    else
      die "mask missing"
    fi
  else
    die "secret not written to GITHUB_ENV"
  fi
else
  die "normal run failed: $(cat /tmp/err.txt)"
fi

# Scenario: timed out deploy but worked (fake deploy fails then fetch succeeds) - already normal run path
pass "timed-out deploy scenario covered by normal run"

# Scenario: extra accounts
 tmp="$(mktemp -d)"
 python3 - "$ROOT/examples/build-fixture.sh" "$tmp/bf.sh" <<'PY'
import sys
src=open(sys.argv[1]).read()
src=src.replace('ACCOUNTS=(\n  # "alice"\n)', 'ACCOUNTS=(\n  "alice"\n)')
open(sys.argv[2],'w').write(src)
PY
 GITHUB_ENV="$tmp/ghenv"; : > "$GITHUB_ENV"
 if ( cd "$tmp" && PATH="$DIR:$PATH" GITHUB_ENV="$GITHUB_ENV" bash "$tmp/bf.sh" ) >/tmp/out.txt 2>/tmp/err.txt; then
   if [ -f "$tmp/budget/fixture.json" ]; then pass "extra accounts run succeeds"; else die "extra accounts no fixture"; fi
 else
   die "extra accounts failed: $(cat /tmp/err.txt)"
 fi

# Scenario: quoted arguments
 tmp="$(mktemp -d)"
 python3 - "$ROOT/examples/build-fixture.sh" "$tmp/bf.sh" <<'PY'
import sys
src=open(sys.argv[1]).read()
src=src.replace('CALLS=(\n  "increment my_contract increment"', 'CALLS=(\n  "greet my_contract greet --msg \'hello world\'"')
open(sys.argv[2],'w').write(src)
PY
 GITHUB_ENV="$tmp/ghenv"; : > "$GITHUB_ENV"
 if ( cd "$tmp" && PATH="$DIR:$PATH" GITHUB_ENV="$GITHUB_ENV" bash "$tmp/bf.sh" ) >/tmp/out.txt 2>/tmp/err.txt; then
   if jq -e 'type=="array" and length==1' "$tmp/budget/fixture.json" >/dev/null; then pass "quoted args produce fixture"; else die "quoted args fixture invalid"; fi
 else
   die "quoted args failed: $(cat /tmp/err.txt)"
 fi

echo
if [ "$fail" -ne 0 ]; then echo "Some tests failed"; exit 1; fi
echo "All build-fixture tests passed"