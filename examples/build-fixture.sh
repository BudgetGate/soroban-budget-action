#!/usr/bin/env bash
# Deploys this commit's contracts to testnet and writes a Budget Gate fixture for them, so each
# run measures the code being built rather than contracts deployed earlier.
#
# Uses a throwaway key funded by friendbot, so no secrets are needed; set BUDGET_GATE_SECRET_KEY
# to a funded testnet account's secret key (from a repository secret) to stop depending on
# friendbot. Needs the stellar CLI
# (stellar/stellar-cli action), jq (preinstalled on GitHub-hosted runners) and Rust with the
# wasm32v1-none target; pin the toolchain in
# rust-toolchain.toml so the baseline and every pull request compile the same wasm.
#
# Edit CONTRACTS and CALLS for your contracts.
set -euo pipefail

# One contract per line: a name for it, its wasm as written by `stellar contract build`, then
# its constructor arguments, if it has a constructor. Contracts are deployed in this order, so a
# constructor can take the ID of a contract listed above it.
CONTRACTS=(
  "my_contract target/wasm32v1-none/release/my_contract.wasm"
  # "token target/wasm32v1-none/release/token.wasm --admin {ADDRESS} --decimal 7"
  # "pool target/wasm32v1-none/release/pool.wasm --token {token}"
)
# One call per line: the name it is reported under (unique; the baseline is matched by it), the
# contract's name from CONTRACTS, the function, then its arguments as for `stellar contract invoke`.
CALLS=(
  "increment my_contract increment"
  # "transfer token transfer --from {ADDRESS} --to {ADDRESS} --amount 10"
  # "set_memo token set_memo --memo 'paid in full'"
  # "transfer_from_alice token transfer --from {alice} --to {ADDRESS} --amount 10"
)
# Setup calls run before measuring, to put state in place (deposits, mints, ...). One per line:
# contract name, function, then arguments, as for `stellar contract invoke`.
SETUP_CALLS=(
  # "vault deposit --from {ADDRESS} --amount 10"
)
# Extra accounts, one name per line, for calls that need authorization from an account other
# than the transaction's source. Each gets a throwaway key funded by friendbot. The account must
# exist: simulating authorization by a missing account skips the signature check and reports far
# less CPU than any real call.
ACCOUNTS=(
  # "alice"
)
# In all three lists, {ADDRESS} is replaced with the funded key's address, {name} with the
# address of the account or the ID of the contract with that name. Lines are split into words as
# a shell would, without running anything: quote an argument that contains spaces, such as text
# or JSON ('Budget Gate', '[1, 2, 3]').
OUT=budget/fixture.json

# Network to measure against (testnet, mainnet, futurenet, or a custom name). Override with NETWORK=...
network="${NETWORK:-testnet}"
# Optional RPC URL for a custom network (passed to the stellar CLI when set).
rpc_url="${RPC_URL:-}"
# Stellar CLI arguments for the selected network; an explicit RPC URL is used when set.
network_args=(--network "$network")
if [ -n "$rpc_url" ]; then
  network_args+=(--rpc-url "$rpc_url")
fi
key=budget-gate-run

# Optional file that defines CONTRACTS, CALLS, ACCOUNTS and SETUP_CALLS as bash arrays.
# CONFIG_FILE is sourced as shell code, so only point it at a file you trust.
if [ -n "${CONFIG_FILE:-}" ]; then
  # shellcheck source=/dev/null
  source "$CONFIG_FILE"
fi

# ---------- validation (#160) ----------
# Collect every known name (contracts + accounts) so placeholders can be checked.
known_names=()
contract_names=()
for entry in "${CONTRACTS[@]}"; do
  read -r cname cwasm crest <<< "$entry"
  [ -n "$cname" ] || continue
  contract_names+=("$cname")
  known_names+=("$cname")
done
for account in ${ACCOUNTS[@]+"${ACCOUNTS[@]}"}; do
  [ -n "$account" ] || continue
  known_names+=("$account")
done

errors=()
# reserved placeholder name
for name in "${known_names[@]}"; do
  if [ "$name" = "ADDRESS" ]; then
    errors+=("reserved placeholder name 'ADDRESS' is used as a contract or account name")
  fi
done
# unique names across contracts and accounts
declare -A name_seen=()
for name in "${known_names[@]}"; do
  [ -n "$name" ] || continue
  if [ -n "${name_seen[$name]:-}" ]; then
    errors+=("duplicate name across contracts and accounts: $name")
  fi
  name_seen[$name]=1
done
# unique call names + known contract names
declare -A call_seen=()
for entry in "${CALLS[@]}"; do
  read -r callname contractname crest <<< "$entry"
  [ -n "$callname" ] || continue
  if [ -n "${call_seen[$callname]:-}" ]; then
    errors+=("duplicate call name: $callname")
  fi
  call_seen[$callname]=1
  # known contract name
  found=0
  for cn in "${contract_names[@]}"; do
    [ "$cn" = "$contractname" ] && { found=1; break; }
  done
  if [ "$found" = "0" ]; then
    errors+=("CALLS names unknown contract: $contractname (in '$entry')")
  fi
done

# placeholder check: every {word} must resolve to ADDRESS or a known name
check_placeholders() {
  local text="$1" label="$2"
  local ph
  # extract {word} tokens
  while IFS= read -r ph; do
    [ -z "$ph" ] && continue
    local inner="${ph#\{}"; inner="${inner%\}}"
    case "$inner" in
      ADDRESS) continue ;;
    esac
    local ok=0
    for kn in "${known_names[@]}"; do
      [ "$kn" = "$inner" ] && { ok=1; break; }
    done
    if [ "$ok" = "0" ]; then
      errors+=("unknown placeholder {$inner} in $label: $text")
    fi
  done < <(printf '%s' "$text" | grep -oE '\{[A-Za-z_][A-Za-z0-9_]*\}' | sort -u)
}

for entry in "${CONTRACTS[@]}"; do
  check_placeholders "$entry" "CONTRACTS"
done
for entry in "${CALLS[@]}"; do
  check_placeholders "$entry" "CALLS"
done
for entry in ${SETUP_CALLS[@]+"${SETUP_CALLS[@]}"}; do
  check_placeholders "$entry" "SETUP_CALLS"
done

if [ "${#errors[@]}" -gt 0 ]; then
  echo "build-fixture.sh: problems found before deploying:" >&2
  for e in "${errors[@]}"; do
    echo "  - $e" >&2
  done
  exit 1
fi

# Testnet RPC calls sometimes time out; try each network step up to three times.
retry() {
  local attempt
  for attempt in 1 2 3; do
    "$@" && return 0
    echo "Attempt $attempt of '$1 $2 $3' failed." >&2
    [ "$attempt" -lt 3 ] && sleep 15
  done
  return 1
}

names=()
ids=()

# Replaces {ADDRESS} and the {name} of each contract deployed so far.
fill() {
  local text="${1//\{ADDRESS\}/$address}" i
  for i in "${!names[@]}"; do
    text="${text//\{${names[$i]}\}/${ids[$i]}}"
  done
  printf '%s' "$text"
}

# Splits $1 into the array `words`, honouring '...' and "..." quotes (xargs parses them; nothing
# is run). An unmatched quote stops the script.
split_words() {
  local list word
  list="$(printf '%s' "$1" | xargs printf '%s\n')" || { echo "Cannot split into words: $1" >&2; return 1; }
  words=()
  while IFS= read -r word; do
    words+=("$word")
  done <<< "$list"
}

id_of() {
  local i
  for i in "${!names[@]}"; do
    [ "${names[$i]}" = "$1" ] && { printf '%s' "${ids[$i]}"; return 0; }
  done
  echo "CALLS names contract '$1', which is not in CONTRACTS." >&2
  return 1
}

# A call from one contract into another costs slightly more or less depending on which of the
# two contract IDs sorts first (in the test repository 558,474 or 559,224 CPU instructions for the
# same code), and the throwaway key gives new IDs every run. So each contract is deployed with a
# salt that puts its ID in its own slice of the ID range, in CONTRACTS order, and the order (and
# the cost) is the same on every run.
B32=ABCDEFGHIJKLMNOPQRSTUVWXYZ234567
# The first 7 bits of the contract hash in a contract strkey, 0-127: the second character holds
# 3 version bits (0) and the top 2 bits, the third character the next 5.
id_prefix() {
  local high="${B32%%"${1:1:1}"*}" low="${B32%%"${1:2:1}"*}"
  echo $(( ${#high} * 32 + ${#low} ))
}

# Prints a salt whose contract ID falls in slice $1 of $2, then that ID. Computing an ID is
# local and fast.
salt_for_slice() {
  local salt id
  while :; do
    salt="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')"
    id="$(stellar contract id wasm --salt "$salt" --source-account "$key" "${network_args[@]}")"
    if (( $(id_prefix "$id") * $2 / 128 == $1 )); then
      printf '%s %s' "$salt" "$id"
      return 0
    fi
  done
}

# Deploys wasm $1 with salt $2, which gives contract ID $3, passing the rest to the constructor.
# A deploy can time out after the network created the contract; retrying the same salt would
# then fail, so a failed attempt first checks whether the contract exists. Deployment and
# constructor are one transaction, so an existing contract has run its constructor.
deploy() {
  local wasm="$1" salt="$2" id="$3" attempt
  shift 3
  for attempt in 1 2 3; do
    stellar contract deploy --wasm "$wasm" --salt "$salt" --source "$key" "${network_args[@]}" -- "$@" >/dev/null && return 0
    if stellar contract fetch --id "$id" "${network_args[@]}" --out-file /dev/null 2>/dev/null; then
      echo "Contract $id exists; an earlier attempt created it." >&2
      return 0
    fi
    echo "Attempt $attempt of deploying $wasm failed." >&2
    [ "$attempt" -lt 3 ] && sleep 15
  done
  return 1
}

account_exists() {
  stellar ledger entry fetch account --account "$1" "${network_args[@]}" | grep -q '"entries":\[{'
}

# Creates account $1 with 10 XLM paid by the run's account. A create that timed out after it
# succeeded would make a retry fail, so a failed attempt first checks whether the account exists.
create_account() {
  local attempt
  for attempt in 1 2 3; do
    stellar tx new create-account --source-account "$key" --destination "$1" --starting-balance 100000000 "${network_args[@]}" >/dev/null && return 0
    account_exists "$1" && return 0
    echo "Attempt $attempt of creating account $1 failed." >&2
    [ "$attempt" -lt 3 ] && sleep 15
  done
  return 1
}

# The run's account: a throwaway key funded by friendbot, or, with BUDGET_GATE_SECRET_KEY, that
# funded account, which then pays for the ACCOUNTS below itself. Friendbot is still needed after a
# testnet reset wipes that account.
if [ -n "${BUDGET_GATE_SECRET_KEY:-}" ]; then
  printf '%s\n' "$BUDGET_GATE_SECRET_KEY" | stellar keys add "$key" --secret-key --overwrite >/dev/null
  if ! account_exists "$key"; then
    echo "The BUDGET_GATE_SECRET_KEY account does not exist (testnet reset?); funding it with friendbot." >&2
    retry stellar keys fund "$key" "${network_args[@]}"
  fi
else
  retry stellar keys generate "$key" "${network_args[@]}" --fund --overwrite
fi
address="$(stellar keys address "$key")"
# For the Action's `execute` input, core signs the measured calls with this run's key. A throwaway
# key is passed to later steps of the job (masked in the log); a BUDGET_GATE_SECRET_KEY is not, so
# a repository secret reaches only the steps the workflow gives it to.
if [ -z "${BUDGET_GATE_SECRET_KEY:-}" ] && [ -n "${GITHUB_ENV:-}" ]; then
  secret="$(stellar keys secret "$key")"
  echo "::add-mask::$secret"
  echo "BUDGET_GATE_SECRET_KEY=$secret" >> "$GITHUB_ENV"
fi
# ${ACCOUNTS[@]+...} expands to nothing for an empty list instead of failing under set -u.
for account in ${ACCOUNTS[@]+"${ACCOUNTS[@]}"}; do
  if [ -n "${BUDGET_GATE_SECRET_KEY:-}" ]; then
    stellar keys generate "$key-$account" --overwrite
    create_account "$(stellar keys address "$key-$account")"
  else
    retry stellar keys generate "$key-$account" "${network_args[@]}" --fund --overwrite
  fi
  names+=("$account")
  ids+=("$(stellar keys address "$key-$account")")
done
OPTIMIZE="${OPTIMIZE:-false}"
CARGO_PROFILE="${CARGO_PROFILE:-}"
CARGO_FEATURES="${CARGO_FEATURES:-}"

build_args=()
if [ "$OPTIMIZE" = "true" ]; then
  build_args+=(--optimize)
fi
if [ -n "$CARGO_PROFILE" ]; then
  build_args+=(--profile "$CARGO_PROFILE")
fi
if [ -n "$CARGO_FEATURES" ]; then
  build_args+=(--features "$CARGO_FEATURES")
fi

build_label="plain"
if [ "$OPTIMIZE" = "true" ]; then
  build_label="optimized"
fi
if [ -n "$CARGO_PROFILE" ]; then
  build_label="${build_label}, profile=${CARGO_PROFILE}"
fi
if [ -n "$CARGO_FEATURES" ]; then
  build_label="${build_label}, features=${CARGO_FEATURES}"
fi
echo "Building contracts (${build_label})..."
stellar contract build "${build_args[@]}"

# ---------- wasm existence check (#160) & optimized resolution (#163) ----------
resolved_contracts=()
for entry in "${CONTRACTS[@]}"; do
  read -r cname cwasm crest <<< "$entry"
  [ -n "$cname" ] || continue
  deploy_wasm="$cwasm"
  if [ "$OPTIMIZE" = "true" ]; then
    opt_wasm="${cwasm%.wasm}.optimized.wasm"
    if [ -f "$opt_wasm" ]; then
      if [ -f "$cwasm" ]; then
        plain_size="$(wc -c < "$cwasm" | tr -d ' ')"
        plain_sha="$(sha256sum "$cwasm" | awk '{print $1}')"
        echo "Plain wasm: $cwasm ($plain_size bytes, sha256=$plain_sha)"
      fi
      deploy_wasm="$opt_wasm"
    fi
  fi
  if [ ! -f "$deploy_wasm" ]; then
    echo "build-fixture.sh: wasm file not found after build: $deploy_wasm" >&2
    echo "Available wasm files:" >&2
    find . -type f -name '*.wasm' 2>/dev/null | sed 's/^/  /' >&2
    exit 1
  fi
  echo "Deploying $cname from: $deploy_wasm"
  resolved_contracts+=("$cname $deploy_wasm${crest:+ $crest}")
done
CONTRACTS=("${resolved_contracts[@]}")

# ---------- wasm size + sha256 report (#162) ----------
wasm_info_file="budget/wasm-info.json"
mkdir -p "$(dirname "$wasm_info_file")"
info_entries=()
for entry in "${CONTRACTS[@]}"; do
  read -r cname cwasm crest <<< "$entry"
  [ -n "$cname" ] || continue
  size="$(wc -c < "$cwasm" | tr -d ' ')"
  sha="$(sha256sum "$cwasm" | awk '{print $1}')"
  info_entries+=("$(jq -cn --arg name "$cname" --arg wasm "$cwasm" --arg build "$build_label" --argjson size "$size" --arg sha "$sha" '{name:$name,wasm:$wasm,build:$build,size:$size,sha256:$sha}')")
done
( IFS=,; printf '[%s]\n' "${info_entries[*]}" ) > "$wasm_info_file"

# base comparison
base_file=""
if [ -n "${GITHUB_BASE_SHA:-}" ]; then
  base_file="$(mktemp)"
  if git show "${GITHUB_BASE_SHA}:budget/wasm-info.json" > "$base_file" 2>/dev/null; then :; else base_file=""; fi
elif git rev-parse --verify HEAD~1 >/dev/null 2>&1; then
  base_file="$(mktemp)"
  if git show "HEAD~1:budget/wasm-info.json" > "$base_file" 2>/dev/null; then :; else base_file=""; fi
fi

# build status table
table="| Contract | Wasm size (bytes) | SHA-256 | Status |\n|---|---|---|---|\n"
for entry in "${info_entries[@]}"; do
  cname="$(printf '%s' "$entry" | jq -r '.name')"
  size="$(printf '%s' "$entry" | jq -r '.size')"
  sha="$(printf '%s' "$entry" | jq -r '.sha256')"
  status="unknown"
  if [ -n "$base_file" ] && [ -f "$base_file" ]; then
    base_entry="$(jq -c --arg n "$cname" '.[] | select(.name==$n)' "$base_file" 2>/dev/null | head -1)"
    if [ -n "$base_entry" ]; then
      base_size="$(printf '%s' "$base_entry" | jq -r '.size')"
      base_sha="$(printf '%s' "$base_entry" | jq -r '.sha256')"
      if [ "$base_size" = "$size" ] && [ "$base_sha" = "$sha" ]; then
        status="unchanged"
      else
        status="changed"
      fi
    else
      status="unknown"
    fi
  fi
  table+="| $cname | $size | $sha | $status |\n"
done

echo "Wasm report:" >&2
printf '%s\n' "$table" >&2
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  printf '%s\n' "$table" >> "$GITHUB_STEP_SUMMARY"
fi
# works without GitHub: already printed above

for i in "${!CONTRACTS[@]}"; do
  split_words "$(fill "${CONTRACTS[$i]}")"
  read -r salt id <<< "$(salt_for_slice "$i" "${#CONTRACTS[@]}")"
  deploy "${words[1]}" "$salt" "$id" "${words[@]:2}"
  names+=("${words[0]}")
  ids+=("$id")
  echo "Deployed this commit's ${words[0]}: $id" >&2
done

# Fixture calls are simulated, not submitted, so they all see the storage the contracts have
# right after deployment. To measure with state in place, submit setup calls here, for example:
# retry stellar contract invoke --id "$(id_of vault)" --source "$key" "${network_args[@]}" -- deposit --from "$address" --amount 5

# Run setup calls to put state in place before measuring.
for setup in ${SETUP_CALLS[@]+"${SETUP_CALLS[@]}"}; do
  split_words "$(fill "$setup")"
  # First word is the contract name.
  contract_name="${words[0]}"
  id="$(id_of "$contract_name")"
  retry stellar contract invoke --id "$id" --source "$key" "${network_args[@]}" -- "${words[@]:1}"
done

entries=()
reported=" "
for call in "${CALLS[@]}"; do
  split_words "$(fill "$call")"
  name="${words[0]}"
  case "$reported" in
    *" $name "*) echo "Two calls in CALLS are named '$name'; give each a unique name." >&2; exit 1 ;;
  esac
  reported+="$name "
  id="$(id_of "${words[1]}")"
  xdr="$(retry stellar contract invoke --id "$id" --source "$key" "${network_args[@]}" --build-only -- "${words[@]:2}")"
  # jq escapes the values, so a name with a quote or backslash still gives valid JSON.
  entries+=("$(jq -cn --arg name "$name" --arg xdr "$xdr" '{name: $name, fixture_id: $name, xdr: $xdr}')")
done

mkdir -p "$(dirname "$OUT")"
( IFS=,; printf '[%s]\n' "${entries[*]}" ) > "$OUT"
echo "Wrote $OUT with ${#entries[@]} call(s)." >&2