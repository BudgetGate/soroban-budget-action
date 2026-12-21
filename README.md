<p align="center"><img src=".github/avatar.png" width="120" alt="Budget Gate logo: a resource-cost gauge behind a gate bar"></p>

# soroban-budget-action

<p align="center">
  <a href="https://github.com/BudgetGate/soroban-budget-action/actions/workflows/ci.yml"><img src="https://github.com/BudgetGate/soroban-budget-action/actions/workflows/ci.yml/badge.svg" alt="Action CI"></a>
  <a href="https://github.com/BudgetGate/soroban-budget-action/releases/latest"><img src="https://img.shields.io/github/v/release/BudgetGate/soroban-budget-action" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/BudgetGate/soroban-budget-action" alt="License: MIT"></a>
</p>

<p align="center"><a href="https://budgetgate.github.io/docs/">Docs</a> · <a href="https://budgetgate.github.io/docs/#see-it-run">Demo (75 s)</a> · <a href="https://budgetgate-dashboard.vercel.app/">Dashboard</a> · <a href="https://github.com/BudgetGate/soroban-budget-core/discussions">Discussions</a></p>

**Budget Gate fails a pull request when a Soroban contract function gets more expensive.** It measures each function through a Soroban RPC, testnet in the examples, so there is no local network to set up, and it keeps the history. Soroban enforces resource limits when a transaction executes, so a change that passes every test can still make a call cost more, or push it past a network limit.

A GitHub Action that runs [soroban-budget-core](https://github.com/BudgetGate/soroban-budget-core) on your Soroban contract calls, comments the cost report on the pull request, and fails the check when a function's cost regresses.

### What the report looks like

Real reports from the public test repository [`budgetgate-action-test`](https://github.com/BudgetGate/budgetgate-action-test), as posted on its pull requests.

**A regression fails the check.** A contract change made `bump` cost more on four of five metrics ([PR #11](https://github.com/BudgetGate/budgetgate-action-test/pull/11#issuecomment-6500058093), [run](https://github.com/BudgetGate/budgetgate-action-test/actions/runs/40898146078)):

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/report-regression-dark.png"><img src="docs/images/report-regression-light.png" width="760" alt="Budget Gate report, badge Regression Detected. Function bump: CPU instructions 291573 to 449005 (+53.99%, 0.11% of the network limit), write bytes 80 to 380 (+375%), read entries 3 to 6 (+100%), write entries 1 to 4 (+300%), all marked REGRESSION; read bytes unchanged at 0, OK."></picture>

**No change passes** ([PR #7](https://github.com/BudgetGate/budgetgate-action-test/pull/7#issuecomment-6493506793), [run](https://github.com/BudgetGate/budgetgate-action-test/actions/runs/40853059748)):

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/report-passing-dark.png"><img src="docs/images/report-passing-light.png" width="760" alt="Budget Gate report, badge Passing. Function bump: CPU instructions 291573, read bytes 0, write bytes 80, read entries 3, write entries 1, each equal to the baseline with a delta of 0 and status OK."></picture>

<details>
<summary>How to read the table, the first run without a baseline, and a failed run</summary>

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/report-how-to-read-dark.png"><img src="docs/images/report-how-to-read-light.png" width="805" alt="The regression report above with its columns numbered. 1 Baseline: the cost measured on the base branch. 2 New: the cost measured for this pull request. 3 Delta and % Change: New minus Baseline, and that as a share of Baseline. 4 % of Cap: the share of the network per-transaction limit for that metric the call uses. 5 Status: REGRESSION fails the check; OK and NEW do not."></picture>

The first run on a repository has no baseline yet, so every function is new and the check passes; the default-branch run then saves one ([PR #27](https://github.com/BudgetGate/budgetgate-action-test/pull/27#issuecomment-7777671330), [run](https://github.com/BudgetGate/budgetgate-action-test/actions/runs/49844009111); the first 5 of 30 rows):

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/report-no-baseline-dark.png"><img src="docs/images/report-no-baseline-light.png" width="760" alt="Budget Gate report, badge Passing, with the note No baseline found: every function is shown as NEW. Function bump: CPU instructions 291573, write bytes 80, read entries 3, write entries 1, baseline n/a, status NEW."></picture>

When core fails, for example on a bad fixture, the report is replaced by a note that links the run; core's error output stays in the log ([PR #1](https://github.com/BudgetGate/budgetgate-action-test/pull/1#issuecomment-6474905442), [run](https://github.com/BudgetGate/budgetgate-action-test/actions/runs/40728868808)):

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/report-failed-dark.png"><img src="docs/images/report-failed-light.png" width="760" alt="Budget Gate report, badge Run Failed: The latest run failed: soroban-budget-core exited with code 2 and did not produce a report. Any earlier report for this PR is out of date. See the workflow run for the error."></picture>

</details>

The pictures are made by `node scripts/report-pictures.mjs` from these comments; see [CONTRIBUTING.md](CONTRIBUTING.md#report-pictures).

**Documentation:** [budgetgate.github.io/docs/action](https://budgetgate.github.io/docs/action/).

> **Status:** early-stage. Not audited and not production-ready.

- **What it does:** Simulates your Soroban fixture calls on each PR, compares CPU, memory, and fee costs against your baseline, comments the diff on the PR, and fails on regressions.
- **What it does not do:** It does not build or deploy your contract for you (unless you add a build/deploy step), and it does not submit transactions on-chain unless `execute: 'true'` is set.
- **Cost:** Free to run on GitHub-hosted runners using public Soroban testnet RPC (no paid RPC or external service required).
- **Permissions:** `contents: read` (plus `contents: write` if using `history-branch` or saving baselines, and `pull-requests: write` for PR comments).

## Usage

Short steps:

1. Add a fixture at `budget/fixture.json`.
2. Add the workflow from the example below.
3. Run on pull requests and pushes to `main`.
4. Read the report in the PR comment or job summary.

You need a [fixture](https://budgetgate.github.io/docs/core/api-reference#fixture-format): a JSON list of signed or `--build-only` transactions that call a deployed contract, for example `budget/fixture.json`.

**A fixture measures whatever contract it calls.** If it calls a contract you deployed once, a pull request that changes the contract's code is measured on the old deployment and shows no change. To measure each commit's own code, build and deploy it in the workflow first and write the fixture against that deployment: see [Measure each commit's contract code](#measure-each-commits-contract-code). The workflow below suits a committed fixture. On a pull request that changes `.rs` files while a committed `fixture-path` stays unchanged, the report says that the new code was probably not measured (`stale-fixture-note: false` turns this off).

```yaml
name: Budget Gate

on:
  pull_request:
    branches: [ main ]
  push:
    branches: [ main ]
  merge_group:

permissions:
  contents: read
  pull-requests: write

# One run per pull request: a newer push cancels the older run, so two runs cannot both post a
# comment. Pushes are grouped by commit, so a default-branch run (and its baseline) is never dropped.
concurrency:
  group: budget-gate-${{ github.workflow }}-${{ github.event.pull_request.number || github.sha }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  budget:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - uses: BudgetGate/soroban-budget-action@v0.2.4
        with:
          fixture-path: budget/fixture.json
          binary-version: 0.2.8
```

- **Core binary:** `binary-version` downloads the runner's binary from that core release (`budget-core-<os>-<arch>`, for example `budget-core-linux-amd64` or `budget-core-windows-arm64.exe`), checks it against the release's `SHA256SUMS`, and caches it. Core releases after v0.2.1 include Linux, macOS and Windows on x64 and arm64; v0.2.1 and earlier only include Linux x64, so on other runners those versions fail with a message saying so. On any other runner, build core yourself and pass `binary-path`.
- **Baseline:** run the workflow on pushes to the default branch as well as on pull requests. Each default-branch push saves the measured snapshot to the Actions cache, and pull requests compare against it. A file at `baseline-path` is used instead when it exists. On a pull request, a committed baseline file is read from the base commit, since the pull request could edit it: a change to it is noted in the comment and applies once merged, and a baseline the pull request adds is not used. A file written by an earlier step (not committed) is used as it is. With neither, every function is reported as new and the comment says no baseline was found. When nothing was cached for the base commit (for example, GitHub evicted the entry), the newest cached baseline is used and the comment says which commit it is from. When nothing is cached at all and `history-branch` is set, the baseline comes from `history.json` on that branch: the base commit's snapshot, else the newest, and the comment says which. The order is: `baseline-path` file, cache, history branch, empty baseline. The history is shared by every step that writes to the same branch, so give each measurement its own `history-branch` if the fallback should only pick its own snapshots. Each measurement has its own cache entries, named from its `fixture-path` (else `new-path`), so two Budget Gate steps in one workflow keep separate baselines; `binary-version` is not part of the name. A fixture run writes its snapshot to `.budgetgate/snapshot-<id>.json` and logs that path, for `actions/upload-artifact`. Baselines saved by an Action version before this change have no such name and are not used: the first pull request after upgrading may say no baseline was found, until the next default-branch push saves one.

  | Event | Base commit looked up in cache | Fallback when missing |
  |-------|--------------------------------|-----------------------|
  | `pull_request` | `pull_request.base.sha` (or checked-out merge base `HEAD^1`) | Prefix fallback to newest cached baseline (with a note) |
  | `push` (existing branch, including force-push) | `before` SHA (or checked-out `HEAD^1`) | Prefix fallback to newest cached baseline (with a note) |
  | `push` (new branch or tag, `before` is 40 zeros) | Measured commit `github.sha` | None — falls through to "No baseline found" |
  | `merge_group` (merge queue) | `merge_group.base_sha` (or checked-out `HEAD^1`) | Prefix fallback to newest cached baseline (with a note) |
  | `schedule` | Measured commit `github.sha` | None — falls through to "No baseline found" |
  | `workflow_dispatch` (manual) | Measured commit `github.sha` | None — falls through to "No baseline found" |
  | `release` | Measured commit `github.sha` | None — falls through to "No baseline found" |
- **Executing the calls (optional, core 0.2.6 or later):** set `execute: true` and give the step `BUDGET_GATE_SECRET_KEY`. With `examples/build-fixture.sh`, the run's throwaway key is passed on to later steps (masked), so on pull requests nothing else is needed; on pushes that use your own key, pass the secret to this step as `measure-contract-code.yml` shows. The report gets a table of each call's result, and the badge reads "Check Failed" instead of "Regression Detected" when the step fails.
- **Accepting a regression (optional):** set `override-label: budget-approved`. A pull request carrying that label passes even with a regression; the comment and summary still show it and name who added the label and when. Only someone with write permission or above should add it (checked via `repos.getCollaboratorPermissionLevel`), and the `labeled` event re-runs the check.
- **History for the dashboard (optional):** set `history-branch: budgetgate-history` and grant `contents: write`. Each default-branch push then appends its snapshot to `history.json` on that branch, creating the branch (with no shared history) on the first run and keeping the last 200 snapshots. Point the [dashboard](https://budgetgate-dashboard.vercel.app/) at `https://raw.githubusercontent.com/<owner>/<repo>/budgetgate-history/history.json`. Public repositories only: the dashboard reads the file without a token. A failure to write the history is a warning, not a failed step.
- **Status badge (optional):** set `badge: true` with `history-branch`. It writes `badge.json` in the Shields.io endpoint format, so the README can show `![Budget Gate](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/<owner>/<repo>/budgetgate-history/badge.json)`. The history, badge and trend files are written in one commit, with the same retry on conflicts as `history.json`.
- **Cache cleanup (optional):** set `baseline-cache-keep: 10` to keep the newest 10 baselines of each measurement in the Actions cache and delete older entries after each successful save. Only keys that start with that measurement's prefix are deleted; build cache entries are never touched. Entries are small (about 10–60 KB for a typical snapshot), so the main gain is keeping the number of entries low; a missing `actions: write` permission is a warning.
- **Commit status (optional):** set `status-context: budget-gate` to write a commit status that outside bots and deployment tools can read. A pass is `success`, a regression is `failure`, a failed run is `error`; the description gives the result and the number of functions measured, and the link opens the workflow run. It is off by default; a missing `statuses: write` permission is a warning.
- **Trend chart (optional):** set `trend-chart: true` with `history-branch`. It writes `trend.svg` with the CPU instructions of each function over the last measurements, readable in light and dark mode; gaps where a function was absent stay gaps. Embed it with `![Budget Gate trend](https://raw.githubusercontent.com/<owner>/<repo>/budgetgate-history/trend.svg)`.
- **Build provenance verification (optional):** set `verify-attestation: true` with `binary-version`. Before the binary runs, the Action runs `gh attestation verify` against the `BudgetGate/soroban-budget-core` repository to check which workflow built the downloaded or cached file. The checksum proves the file matches the release's `SHA256SUMS`; the attestation proves the release workflow produced it. The GitHub CLI is present on GitHub-hosted runners. A failed verification, a release without an attestation, or a runner without `gh` stops the run with an error instead of skipping the check. The token is passed to `gh` through its environment, never on the command line or in the log.
- **Cost in time and quota:** a typical run takes about a minute (CLI install, build, deploy, measure; [54-65 s for three contracts in the test repository](https://github.com/BudgetGate/budgetgate-action-test/actions/runs/40932371005), most of it testnet deploys). It uses one Actions runner minute per run, plus GitHub API calls for comments and cache; the history write is one commit. Cache storage counts against the repository quota.
- **Measure each commit's contract code:**<a id="measure-each-commits-contract-code"></a> copy [`examples/build-fixture.sh`](examples/build-fixture.sh) to `budget/build-fixture.sh`, set `CONTRACTS` (each contract's name, wasm and constructor arguments) and `CALLS` (a unique reported name, the contract, the function and its arguments) in it, pin your Rust toolchain in `rust-toolchain.toml` (`targets = ["wasm32v1-none"]`), and use [`examples/measure-contract-code.yml`](examples/measure-contract-code.yml). Each run builds the contracts, deploys them to testnet in order with a throwaway friendbot-funded key, or with a funded account from an optional `BUDGET_GATE_SECRET_KEY` repository secret so runs do not depend on friendbot (only pushes get the secret, since a pull request's run executes the pull request's own build code; no secrets needed otherwise; `{ADDRESS}` is that key's address and `{<name>}` the ID of a contract deployed earlier, or the address of an extra funded account listed in `ACCOUNTS`, for calls that need authorization from an account other than the source), writes the fixture against those deployments, then runs Budget Gate, so a change to the code shows up in the report. Pinning the toolchain matters: a different Rust version compiles different wasm and changes the measured cost slightly. The workflow caches crates and compiled dependencies on `rust-toolchain.toml` and `Cargo.lock`; the contracts themselves are rebuilt every run and compile to the same wasm as an uncached build. The CLI install, build and deploy add about a minute (54–65 s for three contracts in the test repo, most of it testnet deploys).
- **PR comment:** one comment per pull request, updated on every run. Only a comment written by the token's own identity is updated, so a comment someone else posts with the marker is left alone. Long passing reports (more than 30 table lines, e.g. >5 functions) are folded inside `<details>` by default (`collapse-report: auto`), keeping the status badge, function count/outcome summary, and all baseline, network and execution notes visible above the fold; failing reports stay open, and the job summary is never folded. When core cannot compare (for example, the RPC is down), the comment says the latest run failed and links the workflow run. Commenting needs `pull-requests: write`. Pull requests from forks get a read-only token: the comment cannot be posted there, which is a warning, not a failure. Every run also writes the report to the job summary.
- **Workflow annotations:** on a regression, the Action emits one error annotation attached to `fixture-path` when that file is committed in the repository (so it shows inline in the pull request's Files tab), or without a file when using `new-path` or a generated fixture. Failed runs emit one error annotation without core's stderr. Set `annotations: false` to turn them off.
- **Comments on fork pull requests:** use the pair in `examples/` (`fork-pr.yml` measures with `report-path: budgetgate-report.md` and uploads that report, `post-fork-comment.yml` posts it from `workflow_run` with a write token). Do not switch the measuring workflow to `pull_request_target` to get a comment: it runs with a write token and secrets, and checking out the fork's code in that context lets the pull request run arbitrary code with those permissions. The posting workflow never checks out or executes code from the pull request; it only downloads the report artifact. The Action strips any marker or heading from the artifact, finds the pull request through GitHub's workflow-run data or API, and rejects a `pr-number` input that does not match it.
- **Merge queues:** on a `merge_group` event the baseline for the group's base commit is used, the report goes to the job summary, and no baseline or history is saved from the queue run.
- **Separate comments:** `comment-id` gives a measurement its own comment, so two measurements on one pull request no longer overwrite each other. Without it the marker is the original one and existing comments keep being updated.
- **Pull requests cannot replace the checker:** on a pull request, a core binary (`binary-path`, or the default `./budget-core`) or a `new-path` snapshot that is committed in the repository fails the run, since the pull request could change it. Use `binary-version`, or build core in an earlier step without committing it.

**What is checked before saving.** A snapshot becomes the baseline (and, with `history-branch`, a history entry) only if it is one core reads, following core's [`SCHEMA.md`](https://github.com/BudgetGate/soroban-budget-core/blob/main/SCHEMA.md): `schema_version` `1.0` or `2.0`, at least one function, a unique non-empty `name` for each, and metrics that are numbers of at least 0 (`memory_bytes` and the entry counts may be `null`). Otherwise a warning says why, nothing is saved and the previous baseline stays; the run's result does not change. A snapshot with fewer than half of the baseline's functions is saved with a warning that names both numbers. A cached baseline gets the same check when it is restored, and an existing `history.json` is never overwritten when it is not valid JSON or has an entry without `schema_version` and `functions`: the warning says how to repair it. The Action does not judge the measured values: whether a cost is right is what the comparison is for.

**History size.** `history.json` keeps the last 200 snapshots, compact with one snapshot per line (about 775 KB for 200 snapshots of 20 functions; files written indented by v0.2.4 and earlier are converted on the next write). Each default-branch push adds one commit to the history branch; Git stores each version compressed and packs them as deltas, so the branch grows by roughly the added line per push. To see what a file holds, run `node scripts/history-stats.mjs history.json`. To shorten the branch, replace it with a single commit holding the current file, while no default-branch run is writing (a run that writes at the same time retries, then warns): `git fetch origin budgetgate-history && git checkout --orphan history-squash FETCH_HEAD && git commit -m "Squash the Budget Gate history" && git push --force origin history-squash:budgetgate-history`.

## Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `github-token` | No | `${{ github.token }}` | Token used to post the PR comment. |
| `fixture-path` | No | — | Fixture to simulate with `simulateTransaction`. The measured snapshot becomes the comparison. |
| `rpc-url` | No | core's default (testnet) | Soroban RPC endpoint, used with `fixture-path`. If it contains an API key, pass it from a secret. The value is masked in the log either way. |
| `new-path` | No | `new.json` | An existing snapshot to compare, used when `fixture-path` is not set. On a pull request it must not be committed. |
| `baseline-path` | No | `baseline.json` | Baseline snapshot file. When it does not exist, the cached baseline is used. On a pull request a committed file is read from the base commit. |
| `binary-version` | No | `0.2.8` | Core release to download, for example `0.2.8`; set it to `''` to use `binary-path` instead. Linux, macOS and Windows runners on x64 or arm64 with core releases after v0.2.1; Linux x64 only with v0.2.1 and earlier. |
| `binary-path` | No | `./budget-core` | Path to a `budget-core` binary. Wins over `binary-version`. On a pull request it must not be committed. |
| `execute` | No | `false` | `true` runs core with `--execute`: after measuring, core submits each fixture call and the step fails when one fails on the network (a call that simulates but fails when it runs). Needs core 0.2.6 or later, `fixture-path`, and the source account's secret key in `BUDGET_GATE_SECRET_KEY`. Changes ledger state, so use it with contracts deployed for the run. Any value other than `true` or `false` fails the step. |
| `fail-on-regression` | No | `true` | `false` reports a regression as a warning and lets the step pass: the comment says the regression does not block the merge, and the summary and `regression_detected` still show it. A run that could not compare (core exit `2`, a download error, …) still fails. With `execute`, core exits `1` both for a regression and for a call that failed on the network, so both become warnings. Any value other than `true` or `false` fails the step. |
| `report-dir` | No | — (the runner's temporary folder) | Folder for the file in the `report-path` output. A relative path is resolved from the checkout. A folder inside the checkout is refused, so the report cannot be committed by accident. |
| `comment-header` | No | — | Your own Markdown above the report, in the comment, the job summary and the report file. See [Adding your own text to the comment](#adding-your-own-text-to-the-comment). |
| `comment-header-file` | No | — | A file in the repository with the `comment-header` text. On a pull request it is read from the base commit, so a pull request cannot change its own message. Set the inline input or the file, not both. |
| `comment-footer` | No | — | Your own Markdown below the report, above the "Generated by BudgetGate" line. Same placeholders and sections as `comment-header`. |
| `comment-footer-file` | No | — | A file in the repository with the `comment-footer` text, read like `comment-header-file`. |
| `stale-fixture-note` | No | `true` | On a pull request that changes `.rs` files while the committed `fixture-path` is unchanged, the report notes that the new code was probably not measured, with a link to measuring each commit's code. A fixture written during the job (not tracked by git) never causes the note. If the changed files cannot be listed, the check is skipped with a log line. The result never changes. `false` turns it off. |
| `benchmark-path` | No | — (off) | Writes the measurements to this file for benchmark tracking tools: a JSON list with one `{ "name": "<function> - <metric>", "unit": ..., "value": ... }` for each function and metric (CPU instructions, memory, read and write bytes, read and write entries), where smaller is better. A value core did not report is left out, never written as zero. Written when core exits `0` or `1`; the snapshot itself does not change. See [`examples/benchmark-tracking.yml`](examples/benchmark-tracking.yml) for github-action-benchmark (`tool: customSmallerIsBetter`). |
| `part-name` | No | — | Makes this job one part of a combined report: the step writes a part file (output `part-path`) with its result and report instead of commenting. See [One comment for several jobs](#one-comment-for-several-jobs). |
| `combine-parts` | No | — | A folder with the part files of several jobs. The step runs no core and writes one comment and one job summary. |
| `expected-parts` | No | — | With `combine-parts`: comma-separated part names that must be there. A part without a file is shown as missing. |
| `history-branch` | No | — (off) | Branch that keeps `history.json` for the dashboard, e.g. `budgetgate-history`. Needs `contents: write`. |
| `baseline-cache-keep` | No | — (off) | Keep this many newest cached baselines for each measurement and delete older entries after a successful save. Only keys with this measurement's prefix are deleted. A missing `actions: write` permission is a warning. Whole number from 1 to 1000. |
| `status-context` | No | — (off) | Commit status context name. When set, writes a status on the measured commit: `success` for a pass, `failure` for a regression and `error` for a failed run. The description gives the result and the number of functions measured, and the link opens the workflow run. Needs `statuses: write`; a missing permission is a warning. |
| `working-directory` | No | — | Directory to run the Action in. Relative paths in the other inputs are resolved against it. |
| `save-on` | No | `push` | Comma-separated events that may save a baseline: `push`, `schedule`, `workflow_dispatch`. |
| `baseline-branches` | No | — (the default branch) | Comma-separated branch names or glob patterns that save and use baselines. |
| `baseline-release` | No | — | Release tag, or `latest`, whose snapshot asset is used as the baseline on pull requests. |
| `override-label` | No | — (off) | Label that accepts a regression on a pull request, e.g. `budget-approved`, when it was added by someone with write access. |
| `comment` | No | `always` | When to post the PR comment: `always`, `on-failure`, `on-change` or `never`. |
| `regression-label` | No | — (off) | Label added to a pull request on a regression and removed when it passes. |
| `issue-on-regression` | No | `false` | `true` opens or updates an issue on a regression during a default-branch push. |
| `check-name` | No | — (off) | Name of a check run to create on the measured commit with the report. |
| `status-badge` | No | `false` | `true` adds an `img.shields.io` badge of the result under the report's title, with the result as its alt text. By default the report loads nothing from another site: the result is the first line of the comment, in words with a symbol (✅ Passing, ❌ Regression detected, ❌ Check failed with `execute`, ⚠️ Run failed, ⏭️ Skipped), in the report's `language`, so it also shows in email notifications and to screen readers. Any value other than `true` or `false` fails the step. |
| `require-baseline` | No | `false` | `true` fails the step (`result` `error`) when there is no real baseline to compare against (`baseline-source` `none` or `unusable`), after the report is posted, so a protected branch cannot pass without a comparison. Any value other than `true` or `false` fails the step. |
| `max-delta-pct` | No | — (core's default, 10) | Passed to core as `--max-delta-pct`: the largest increase of any metric, in percent, that is not a regression. `0` turns it off. |
| `cap-warning-pct` | No | — (core's default, 80) | Passed to core as `--cap-warning-pct`: the share of a network limit, in percent, at which core warns. `0` turns it off. |
| `fail-on-cap-warning` | No | — (off) | `true` passes `--fail-on-cap-warning`, so a cap warning fails the step like a regression. |
| `max-cpu-increase` | No | — (off) | Passed to core as `--max-cpu-increase`: the largest absolute increase in CPU instructions that is not a regression. |
| `max-read-bytes-increase` | No | — (off) | Passed to core as `--max-read-bytes-increase`. |
| `max-write-bytes-increase` | No | — (off) | Passed to core as `--max-write-bytes-increase`. |
| `max-read-entries-increase` | No | — (off) | Passed to core as `--max-read-entries-increase`. |
| `max-write-entries-increase` | No | — (off) | Passed to core as `--max-write-entries-increase`. |
| `history-limit` | No | `200` | Maximum number of snapshots to keep in `history.json` (whole number from `1` to `2000`). Lowering it trims older snapshots on the next write and logs how many were dropped. Roughly 200 snapshots of a 20-function contract are ~1 MB. |
| `history-file` | No | `history.json` | Path of the history file on `history-branch`, such as `contracts/token/history.json`, to keep one history per contract. Relative, with `/` between folders. |
| `allow-unsafe-event` | No | `false` | `true` confirms a `pull_request_target` or `workflow_run` setup is safe: it silences the warning and allows `execute: true` there. |
| `skip` | No | `false` | `true` ends the step early without measuring or saving a baseline, and marks the summary and an existing PR comment as skipped. |
| `language` | No | `en` | Language of the Action's own report text: `en` or `es`. |
| `annotations` | No | `true` | `true` emits at most one workflow error annotation on regression (attached to a committed `fixture-path` so it appears in the PR Files tab, or without a file when generated or in `new-path` mode) or on failure (without core's stderr). Set `false` to disable. |
| `collapse-report` | No | `auto` | When to fold the report table in the PR comment: `auto` (folds passing reports over 30 lines while keeping status, summary and notes above the fold; failing reports stay open), `always`, or `never`. The job summary is never folded. |
| `comment-id` | No | — | Identity for the PR comment, so separate measurements on one pull request keep separate comments (letters, digits, `.`, `_` or `-`). |
| `post-comment` | No | `false` | Post a ready report from `report-path` instead of measuring, for `workflow_run` posting on fork pull requests. |
| `report-path` | No | — | Path to write the report file when measuring (for fork workflows), or to read and post when `post-comment` is `true`. |
| `pr-number` | No | — | Pull request number the report belongs to; validated against the workflow run when posting. |
| `badge` | No | `false` | `true` also writes `badge.json` (Shields.io endpoint format) on the history branch from the latest default-branch run; needs `history-branch`. |
| `trend-chart` | No | `false` | `true` also writes `trend.svg` (CPU per function over the last measurements) on the history branch; needs `history-branch`. |
| `verify-attestation` | No | `false` | `true` verifies the downloaded core binary's build provenance with the GitHub CLI before running it; needs `binary-version`. |

**Thresholds.** The threshold inputs are passed to core as the flags of the same name, in both modes (`fixture-path` and `new-path`). One left empty passes nothing, so core's own default applies ([core reference](https://budgetgate.github.io/docs/core/api-reference)). Core checks the values: one it rejects fails the step as a failed run. The PR comment lists the thresholds a workflow set, above the report. For example, to allow a 15% increase and fail before a function reaches half of a network limit:

```yaml
      - uses: BudgetGate/soroban-budget-action@v0.2.4
        with:
          fixture-path: budget/fixture.json
          binary-version: '0.2.8'
          max-delta-pct: '15'
          cap-warning-pct: '50'
          fail-on-cap-warning: 'true'
```

Inputs are checked before anything is downloaded or run. `binary-version` must be a release version such as `0.2.8` (no leading `v`) or `latest`; the file at `fixture-path`, or else at `new-path` (default `new.json`), must exist. `rpc-url` without `fixture-path` is ignored with a warning, and so is a `baseline-path` that is a directory.

## Outputs

| Output | Description |
|--------|-------------|
| `regression_detected` | `"true"` when core exited `1` (a regression, or with `execute` a call that failed on the network; the report says which), otherwise `"false"`. Also `"false"` when core failed: use `result` to tell the two apart. |
| `result` | `pass`, `regression`, `skipped` or `error`: what decided the step. Set on every run, including invalid inputs and core failures. `regression` means core exited `1`: with `execute`, a call that failed on the network gives the same exit code, so the report says which. |
| `functions_measured` | Number of functions in the snapshot core compared, for example `"3"`. Empty when core failed before writing it. |
| `baseline_found` | `"false"` when no baseline was found and everything was compared against an empty one (every function is new), otherwise `"true"`. Empty when the run failed before looking. |
| `regression_accepted` | `"true"` when a regression was accepted with `override-label`; `result` is then `pass`. |
| `report-path` | Path of a Markdown file with the same report as the job summary. When core could not compare, it holds the failed-run note, never core's error output (it can contain the RPC URL). The file is UTF-8, has `\n` line endings and ends with one newline. It is in the runner's temporary folder (or `report-dir`), outside the checkout, so it cannot be committed by accident. Each step gets its own file name. Empty when the Action stopped before core ran. |
| `part-path` | With `part-name`: the part file to upload as an artifact for the combining job. |
| `benchmark-path` | Absolute path of the file written for `benchmark-path`. Empty when the input is off, when core could not compare, or when the snapshot could not be read (a warning). |
| `baseline-source` | Where the baseline came from: `file` (`baseline-path` as it is), `base-commit` (a committed `baseline-path`, read from the pull request's base commit), `release` (`baseline-release`), `cache` (cached for the base commit), `cache-other-commit` (the newest cached baseline of another commit; deltas include changes between the two), `history` (a snapshot from `history-file` on `history-branch`, after the cache had none), `none` (no baseline: every function is new) or `unusable` (one was found, but its `schema_version` is not `1.0` or `2.0`: every function is new). The report's note says the same. `baseline_found` is `"false"` exactly when this is `none` or `unusable`. Empty when the run failed before looking. |
| `baseline-commit` | The commit the baseline was measured at: the `commit_sha` it records, else the commit in its cache key or history entry. Empty when unknown. |
| `baseline-generated-at` | When the baseline was measured (its `generated_at`). Empty when it does not record a time. |
| `baseline-age-days` | Whole days since `baseline-generated-at`. Empty when that is empty. |
| `snapshot-path` | Absolute path of the snapshot that was compared: `.budgetgate/snapshot-<scope>.json` measured from `fixture-path`, or the `new-path` file. Set as soon as core finishes, on a pass and on a regression, before the comment and the baseline are written, so a later failure leaves it set. Empty when core failed. Its number of functions is `functions_measured`. |
| `snapshot-commit` | The `commit_sha` that snapshot records. Empty when it has none or core failed. |
| `snapshot-network` | The `network` that snapshot records. Empty when it has none or core failed. |
| `snapshot-schema-version` | The `schema_version` of that snapshot. Empty when core failed. |

Outputs are a stable interface: a name or value listed here is not renamed or removed in a patch or minor release. A change is made by adding a new output, listing the old one as deprecated in the CHANGELOG, and removing it no earlier than the next major release. [`examples/use-result.yml`](examples/use-result.yml) reads `result` in a later job:

```yaml
jobs:
  budget:
    runs-on: ubuntu-latest
    outputs:
      result: ${{ steps.budget.outputs.result }}
    steps:
      - uses: actions/checkout@v7
      - id: budget
        continue-on-error: true
        uses: BudgetGate/soroban-budget-action@v0.2.4
        with:
          fixture-path: budget/fixture.json
          binary-version: '0.2.8'
  decide:
    needs: budget
    runs-on: ubuntu-latest
    steps:
      - if: needs.budget.outputs.result == 'error'
        run: echo "::error::Budget Gate could not measure; this is not a cost regression." && exit 1
      - if: needs.budget.outputs.result == 'regression'
        run: echo "::error::Resource costs regressed." && exit 1
```

### Token permissions

Each feature needs one permission of the workflow token. At the start of a run the Action logs the permissions the features that are on need. When one is missing, the warning gives the complete `permissions:` block, so a single change fixes them all. None of these fails the step: the report is still in the job summary.

<!-- permissions-table -->
| Feature | Permission |
|---------|------------|
| Reading the baseline and comment-*-file from the base commit | `contents: read` |
| The pull request comment (`comment` other than `never`) | `pull-requests: write` |
| `regression-label` | `pull-requests: write` |
| `check-name` | `checks: write` |
| `issue-on-regression` | `issues: write` |
| `history-branch` | `contents: write` |
| `baseline-cache-keep` | `actions: write` |
| `status-context` | `statuses: write` |
<!-- /permissions-table -->

- **Pull requests from forks** get a read-only token from GitHub. The Action sees this from the event, does not try to comment, label or create a check run, and says the report is in the job summary.
- **A token given through `github-token`** that lacks a right gets its own message: a fine-grained token needs the matching repository permission (for example *Pull requests: Read and write*), and a classic token needs the `repo` scope.
- **Read-only by setting:** if the workflow already lists the permission, a repository or organisation setting makes the token read-only. Look under Settings → Actions → General → Workflow permissions. An organisation can force this for all of its repositories.

### Keeping the report as a file

The report of a passing, failing and failed run can all be uploaded with one condition: `always()` runs the step after a failure, and the `report-path` check skips it when there is no report.

```yaml
      - uses: BudgetGate/soroban-budget-action@v0.2.4
        id: budget
        with:
          fixture-path: budget-fixture.json
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: always() && steps.budget.outputs.report-path != ''
        with:
          name: budget-report
          path: ${{ steps.budget.outputs.report-path }}
```

To collect the reports of several steps in one place, give each the same `report-dir`, such as `${{ runner.temp }}/budget-reports`, and upload the folder. A `report-dir` inside the checkout fails the step. To add the report to a release:

```yaml
      - if: always() && steps.budget.outputs.report-path != ''
        env:
          GH_TOKEN: ${{ github.token }}
        run: gh release upload "${{ github.ref_name }}" "${{ steps.budget.outputs.report-path }}#Budget report" --clobber
```

### Adding your own text to the comment

Tell contributors what to do when the check fails, such as where your budget policy is and whom to ask:

```yaml
      - uses: BudgetGate/soroban-budget-action@v0.2.4
        with:
          fixture-path: budget-fixture.json
          comment-footer: |
            {{#failing}}Need a higher budget for {{commit}}? Follow the [budget policy](https://github.com/acme/handbook/blob/main/budget-policy.md) and ask @acme/platform.{{/failing}}
            {{#failed}}The check could not run: see the [workflow run]({{run_url}}).{{/failed}}
```

- **Placeholders:** `{{result}}` (`passing`, `regression detected` or `run failed`), `{{commit}}` (short SHA), `{{run_url}}`, `{{pr_number}}` and `{{repository}}`. An unknown placeholder is left as it is, with a warning.
- **Sections:** text between `{{#passing}}` and `{{/passing}}` appears only on a passing run. `{{#failing}}` is for a regression, and `{{#failed}}` is for a run where core could not compare.
- **Mentions** you write work as written. Contract and function names in the report come from the fixture, so the Action stops them from mentioning anybody.
- **Markers:** the text can contain `<!-- budgetgate-report -->`. The Action makes it harmless, so it still finds its own comment.
- **Length:** the report has priority. When the comment would be longer than GitHub's 65,536 characters, the footer is left out first, then the header, each with a warning.
- With `comment: on-change`, placeholders that differ on every run, such as `{{commit}}`, count as a change.

### From warnings to a required check

Unlike `continue-on-error`, `fail-on-regression: false` still fails the step when the Action cannot compare, so a broken RPC or fixture is not hidden. A gentle way to adopt Budget Gate:

1. **Watch.** Set `fail-on-regression: false` for a few weeks. Every pull request gets the report, and regressions show as warnings.
2. **Block on main.** Fail only pull requests into `main`, with an expression: `fail-on-regression: ${{ github.base_ref == 'main' }}`. It gives the string `true` or `false`, which is all the input accepts.
3. **Require it.** Remove the input (it defaults to `true`), and make the Budget Gate check required in the branch protection or ruleset of `main`.

### One comment for several jobs

Repositories that measure contracts in parallel jobs can post one comment for all of them, instead of one per job. [`examples/combined-report.yml`](examples/combined-report.yml) shows the whole workflow:

1. Each measuring job sets `part-name`. It writes its result and report to a part file instead of commenting, and uploads it with `actions/upload-artifact` under `if: always()`.
2. A last job with `needs:` and `if: always()` downloads all parts and runs the Action with `combine-parts` (and `expected-parts`). It runs no core, and only this job needs `pull-requests: write`.

- **Overall result:** the worst part, from each job's recorded result (core's exit code), never from the report text. A failed or missing part ranks above a regression, and a regression above a pass. The combining step fails unless every part passed.
- **Order and folding:** parts are ordered by name. Passing parts are folded in `<details>`, and the others are open.
- **Missing parts:** a part named in `expected-parts` that has no file is shown as missing, not as a pass.
- **Size:** when the comment would be longer than GitHub's 65,536 characters, passing parts lose their report first, keeping their heading and result. Then the other reports are cut to an equal share, each with a note that the full report is in that job's summary. The job summary uses the same rule with its 1 MiB limit.

### Requiring a real comparison

A report against no baseline passes, with every function new. To fail instead, for example on a release branch, set `require-baseline: true`; or act on the outputs yourself:

```yaml
    - name: Run Budget Gate
      id: budget
      uses: BudgetGate/soroban-budget-action@v0.2.4
      with:
        fixture-path: budget/fixture.json
        binary-version: '0.2.8'
    - name: Refuse a stale or missing baseline
      if: steps.budget.outputs.baseline-source == 'none' || steps.budget.outputs.baseline-source == 'unusable' || steps.budget.outputs.baseline-source == 'cache-other-commit'
      run: |
        echo "::error::No baseline from the base commit (baseline-source ${{ steps.budget.outputs.baseline-source }})"
        exit 1
```

### Using the snapshot in later steps

The snapshot is the measured cost of every function at this commit. Give the Action step an `id` to read its outputs. Quote the path in shell steps: it can contain spaces, and it is a Windows path on Windows runners.

Keep it as an artifact, for example to look at a pull request's numbers after the run:

```yaml
    - name: Run Budget Gate
      id: budget
      uses: BudgetGate/soroban-budget-action@v0.2.4
      with:
        fixture-path: budget/fixture.json
        binary-version: '0.2.8'
    - uses: actions/upload-artifact@v7
      if: always() && steps.budget.outputs.snapshot-path != ''
      with:
        name: budget-snapshot-${{ steps.budget.outputs.snapshot-commit }}
        path: ${{ steps.budget.outputs.snapshot-path }}
```

Compare two branches by hand: download the artifacts of two runs, say `main.json` and `feature.json`, and run core on them with `budget-core --baseline main.json --new feature.json`. It prints the same table as the comment and exits `1` on a regression.

Open it in the [dashboard](https://budgetgate-dashboard.vercel.app/): it reads a single snapshot as well as a history, from a URL. Serve the downloaded file over `http://localhost` (for example `npx http-server --cors` in its folder) and enter that URL as the data source.

### Measuring on more than one network

[`examples/multi-network.yml`](examples/multi-network.yml) keeps testnet and mainnet measurements apart in one workflow. Testnet runs on each pull request and push to `main`, measuring the contracts each commit deploys. Mainnet runs on a schedule (and by hand), measuring read-only calls on a contract already deployed there. Each network has its own fixture path, cache scope, `history-file` (`budget/testnet/history.json` and `budget/mainnet/history.json`) and `comment-id`, so their baselines, comments and histories never mix.

Mainnet numbers show how the same read-only calls cost on mainnet today, including gas limits and protocol changes that reach mainnet only later. They do **not** compare with testnet numbers: the networks are not comparable, and a mainnet snapshot cannot be used as a testnet baseline. This workflow cannot deploy contracts to mainnet; it only simulates read-only calls. The mainnet job never sets `execute` and has no signing key in its environment, so no step can submit a transaction to mainnet.

## Examples

[`examples/`](examples/) has a workflow that builds, deploys and measures each commit's contract code (`measure-contract-code.yml` with `build-fixture.sh`), a single-contract workflow with a committed fixture, a monorepo workflow that only runs when contract code changes, and a chat notification workflow (`notify-chat.yml`) for Slack, Discord, or Microsoft Teams/JSON webhooks on regressions, failures, and recoveries.

In `build-fixture.sh`, set `OPTIMIZE=true` to pass `--optimize` to `stellar contract build` and deploy the `.optimized.wasm` output (off by default; `CARGO_PROFILE` and `CARGO_FEATURES` are also supported). Measure the build you actually deploy, and generate a new baseline whenever you switch build options.

## Development

How a run works and why: [ARCHITECTURE.md](ARCHITECTURE.md). Changes per release: [CHANGELOG.md](CHANGELOG.md).

See [CONTRIBUTING.md](CONTRIBUTING.md). In short, with Node.js 24:

```bash
npm ci
npm test          # Jest; GitHub, core and the cache are mocked
npm run build     # bundles src/ into dist/index.js, which action.yml runs
```

Commit all of `dist/` with every change under `src/`; CI fails when any file in it differs from a fresh build.

## Community

Questions and ideas: [GitHub Discussions](https://github.com/BudgetGate/soroban-budget-core/discussions). Contributions are welcome; see [`CONTRIBUTING.md`](CONTRIBUTING.md) and the [open issues](https://github.com/BudgetGate/soroban-budget-action/issues).

## Security

See [SECURITY.md](SECURITY.md).

**Avoid `pull_request_target` and `workflow_run` when building PR code:**
1. A fork opens a pull request with modified build scripts or contract code.
2. `pull_request_target` (and `workflow_run`) runs in the base repository's context with a write `GITHUB_TOKEN` and repository secrets.
3. Checking out and building the PR's commit lets untrusted code read those secrets or push to the repository.

Use `pull_request` instead. When `pull_request_target` or `workflow_run` is detected, the Action logs a warning (and blocks `execute: true` so `BUDGET_GATE_SECRET_KEY` is not exposed) unless `allow-unsafe-event: true` is set to confirm the setup is safe.

## License

[MIT](LICENSE)

### Skipping measurement (`skip`)

Pass `skip: true` (for example from a previous path-filter step; see [examples/skip-docs-only.yml](./examples/skip-docs-only.yml)) to end the step early without measuring or saving a baseline. The job summary notes the skipped commit, `outputs.result` is set to `skipped`, and any existing BudgetGate PR comment is updated so it does not leave an earlier commit's pass/fail status looking current.

Commit messages are intentionally not read by the Action itself because pull request authors control commit messages and could otherwise bypass a required check silently.

### Report language (`language`)

Set `language` (`en` or `es`, default `en`) to translate the Action's own heading, notes, and footer. Core's resource table and workflow logs remain in English. Unknown language values fail with the list of available languages.

## Verifying a release

Every tagged release attests `dist/**` with `actions/attest-build-provenance`. To verify a tagged version's bundled code against its source commit:

```bash
gh attestation verify dist/index.js --repo BudgetGate/soroban-budget-action
```

## Multiple contracts (`history-file`)

Use `history-file` to keep a separate history file per contract on the same `history-branch`:

```yaml
- name: Budget Gate (token)
  uses: BudgetGate/soroban-budget-action@v0.2.4
  with:
    fixture-path: contracts/token/fixture.json
    baseline-path: contracts/token/baseline.json
    history-branch: budgetgate-history
    history-file: contracts/token/history.json

- name: Budget Gate (vault)
  uses: BudgetGate/soroban-budget-action@v0.2.4
  with:
    fixture-path: contracts/vault/fixture.json
    baseline-path: contracts/vault/baseline.json
    history-branch: budgetgate-history
    history-file: contracts/vault/history.json
```

To chart one contract, paste its file's raw URL into the dashboard's data source field:
- Token: `https://raw.githubusercontent.com/<owner>/<repo>/budgetgate-history/contracts/token/history.json`
- Vault: `https://raw.githubusercontent.com/<owner>/<repo>/budgetgate-history/contracts/vault/history.json`
