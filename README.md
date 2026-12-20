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

**Documentation:** [budgetgate.github.io/docs/action](https://budgetgate.github.io/docs/action/).

> **Status:** early-stage. Not audited and not production-ready.

## Usage

Short steps:

1. Add a fixture at `budget/fixture.json`.
2. Add the workflow from the example below.
3. Run on pull requests and pushes to `main`.
4. Read the report in the PR comment or job summary.

You need a [fixture](https://budgetgate.github.io/docs/core/api-reference#fixture-format): a JSON list of signed or `--build-only` transactions that call a deployed contract, for example `budget/fixture.json`.

**A fixture measures whatever contract it calls.** If it calls a contract you deployed once, a pull request that changes the contract's code is measured on the old deployment and shows no change. To measure each commit's own code, build and deploy it in the workflow first and write the fixture against that deployment: see [Measure each commit's contract code](#measure-each-commits-contract-code). The workflow below suits a committed fixture.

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
- **Baseline:** run the workflow on pushes to the default branch as well as on pull requests. Each default-branch push saves the measured snapshot to the Actions cache, and pull requests compare against it. A file at `baseline-path` is used instead when it exists. On a pull request, a committed baseline file is read from the base commit, since the pull request could edit it: a change to it is noted in the comment and applies once merged, and a baseline the pull request adds is not used. A file written by an earlier step (not committed) is used as it is. With neither, every function is reported as new and the comment says no baseline was found. When nothing was cached for the base commit (for example, GitHub evicted the entry), the newest cached baseline is used and the comment says which commit it is from.
- **Executing the calls (optional, core 0.2.6 or later):** set `execute: true` and give the step `BUDGET_GATE_SECRET_KEY`. With `examples/build-fixture.sh`, the run's throwaway key is passed on to later steps (masked), so on pull requests nothing else is needed; on pushes that use your own key, pass the secret to this step as `measure-contract-code.yml` shows. The report gets a table of each call's result, and the badge reads "Check Failed" instead of "Regression Detected" when the step fails.
- **Accepting a regression (optional):** set `override-label: budget-approved`. A pull request carrying that label passes even with a regression; the comment and summary still show it and name who added the label and when. Only someone with write permission or above should add it (checked via `repos.getCollaboratorPermissionLevel`), and the `labeled` event re-runs the check.
- **History for the dashboard (optional):** set `history-branch: budgetgate-history` and grant `contents: write`. Each default-branch push then appends its snapshot to `history.json` on that branch, creating the branch (with no shared history) on the first run and keeping the last 200 snapshots. Point the [dashboard](https://budgetgate-dashboard.vercel.app/) at `https://raw.githubusercontent.com/<owner>/<repo>/budgetgate-history/history.json`. Public repositories only: the dashboard reads the file without a token. A failure to write the history is a warning, not a failed step.
- **Status badge (optional):** set `badge: true` with `history-branch`. It writes `badge.json` in the Shields.io endpoint format, so the README can show `![Budget Gate](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/<owner>/<repo>/budgetgate-history/badge.json)`. The history, badge and trend files are written in one commit, with the same retry on conflicts as `history.json`.
- **Trend chart (optional):** set `trend-chart: true` with `history-branch`. It writes `trend.svg` with the CPU instructions of each function over the last measurements, readable in light and dark mode; gaps where a function was absent stay gaps. Embed it with `![Budget Gate trend](https://raw.githubusercontent.com/<owner>/<repo>/budgetgate-history/trend.svg)`.
- **Build provenance verification (optional):** set `verify-attestation: true` with `binary-version`. Before the binary runs, the Action runs `gh attestation verify` against the `BudgetGate/soroban-budget-core` repository to check which workflow built the downloaded or cached file. The checksum proves the file matches the release's `SHA256SUMS`; the attestation proves the release workflow produced it. The GitHub CLI is present on GitHub-hosted runners. A failed verification, a release without an attestation, or a runner without `gh` stops the run with an error instead of skipping the check. The token is passed to `gh` through its environment, never on the command line or in the log.
- **Cost in time and quota:** a typical run takes about a minute (CLI install, build, deploy, measure; [54-65 s for three contracts in the test repository](https://github.com/BudgetGate/budgetgate-action-test/actions/runs/40932371005), most of it testnet deploys). It uses one Actions runner minute per run, plus GitHub API calls for comments and cache; the history write is one commit. Cache storage counts against the repository quota.
- **Measure each commit's contract code:**<a id="measure-each-commits-contract-code"></a> copy [`examples/build-fixture.sh`](examples/build-fixture.sh) to `budget/build-fixture.sh`, set `CONTRACTS` (each contract's name, wasm and constructor arguments) and `CALLS` (a unique reported name, the contract, the function and its arguments) in it, pin your Rust toolchain in `rust-toolchain.toml` (`targets = ["wasm32v1-none"]`), and use [`examples/measure-contract-code.yml`](examples/measure-contract-code.yml). Each run builds the contracts, deploys them to testnet in order with a throwaway friendbot-funded key, or with a funded account from an optional `BUDGET_GATE_SECRET_KEY` repository secret so runs do not depend on friendbot (only pushes get the secret, since a pull request's run executes the pull request's own build code; no secrets needed otherwise; `{ADDRESS}` is that key's address and `{<name>}` the ID of a contract deployed earlier, or the address of an extra funded account listed in `ACCOUNTS`, for calls that need authorization from an account other than the source), writes the fixture against those deployments, then runs Budget Gate, so a change to the code shows up in the report. Pinning the toolchain matters: a different Rust version compiles different wasm and changes the measured cost slightly. The workflow caches crates and compiled dependencies on `rust-toolchain.toml` and `Cargo.lock`; the contracts themselves are rebuilt every run and compile to the same wasm as an uncached build. The CLI install, build and deploy add about a minute (54–65 s for three contracts in the test repo, most of it testnet deploys).
- **PR comment:** one comment per pull request, updated on every run. Only a comment written by the token's own identity is updated, so a comment someone else posts with the marker is left alone. When core cannot compare (for example, the RPC is down), the comment says the latest run failed and links the workflow run. Commenting needs `pull-requests: write`. Pull requests from forks get a read-only token: the comment cannot be posted there, which is a warning, not a failure. Every run also writes the report to the job summary.
- **Comments on fork pull requests:** use the pair in `examples/` (`fork-pr.yml` measures with `report-path: budgetgate-report.md` and uploads that report, `post-fork-comment.yml` posts it from `workflow_run` with a write token). Do not switch the measuring workflow to `pull_request_target` to get a comment: it runs with a write token and secrets, and checking out the fork's code in that context lets the pull request run arbitrary code with those permissions. The posting workflow never checks out or executes code from the pull request; it only downloads the report artifact. The Action strips any marker or heading from the artifact, finds the pull request through GitHub's workflow-run data or API, and rejects a `pr-number` input that does not match it.
- **Merge queues:** on a `merge_group` event the baseline for the group's base commit is used, the report goes to the job summary, and no baseline or history is saved from the queue run.
- **Separate comments:** `comment-id` gives a measurement its own comment, so two measurements on one pull request no longer overwrite each other. Without it the marker is the original one and existing comments keep being updated.
- **Pull requests cannot replace the checker:** on a pull request, a core binary (`binary-path`, or the default `./budget-core`) or a `new-path` snapshot that is committed in the repository fails the run, since the pull request could change it. Use `binary-version`, or build core in an earlier step without committing it.

## Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `github-token` | No | `${{ github.token }}` | Token used to post the PR comment. |
| `fixture-path` | No | — | Fixture to simulate with `simulateTransaction`. The measured snapshot becomes the comparison. |
| `rpc-url` | No | core's default (testnet) | Soroban RPC endpoint, used with `fixture-path`. If it contains an API key, pass it from a secret. The value is masked in the log either way. |
| `new-path` | No | `new.json` | An existing snapshot to compare, used when `fixture-path` is not set. On a pull request it must not be committed. |
| `baseline-path` | No | `baseline.json` | Baseline snapshot file. When it does not exist, the cached baseline is used. On a pull request a committed file is read from the base commit. |
| `binary-version` | No | — | Core release to download, for example `0.2.8`. Linux, macOS and Windows runners on x64 or arm64 with core releases after v0.2.1; Linux x64 only with v0.2.1 and earlier. |
| `binary-path` | No | `./budget-core` | Path to a `budget-core` binary. Wins over `binary-version`. On a pull request it must not be committed. |
| `execute` | No | `false` | `true` runs core with `--execute`: after measuring, core submits each fixture call and the step fails when one fails on the network (a call that simulates but fails when it runs). Needs core 0.2.6 or later, `fixture-path`, and the source account's secret key in `BUDGET_GATE_SECRET_KEY`. Changes ledger state, so use it with contracts deployed for the run. Any value other than `true` or `false` fails the step. |
| `fail-on-regression` | No | `true` | `false` reports a regression as a warning and lets the step pass: the comment says the regression does not block the merge, and the summary and `regression_detected` still show it. A run that could not compare (core exit `2`, a download error, …) still fails. With `execute`, core exits `1` both for a regression and for a call that failed on the network, so both become warnings. Any value other than `true` or `false` fails the step. |
| `report-dir` | No | runner temp folder | Folder for the file in the `report-path` output. A relative path is resolved from the checkout. A folder inside the checkout is refused, so the report cannot be committed by accident. |
| `comment-header` / `comment-footer` | No | — | Your own Markdown above and below the report, in the comment, the job summary and the report file. See [Adding your own text to the comment](#adding-your-own-text-to-the-comment). |
| `comment-header-file` / `comment-footer-file` | No | — | The same text from a file in the repository. On a pull request it is read from the base commit, so a pull request cannot change its own message. Set the inline input or the file, not both. |
| `history-branch` | No | — (off) | Branch that keeps `history.json` for the dashboard, e.g. `budgetgate-history`. Needs `contents: write`. |
| `comment-id` | No | — | Identity for the PR comment, so separate measurements on one pull request keep separate comments (letters, digits, `.`, `_` or `-`). |
| `post-comment` | No | `false` | Post a ready report from `report-path` instead of measuring, for `workflow_run` posting on fork pull requests. |
| `report-path` | No | — | Path to write the report file when measuring (for fork workflows), or to read and post when `post-comment` is `true`. |
| `pr-number` | No | — | Pull request number the report belongs to; validated against the workflow run when posting. |

## Outputs

| Output | Description |
|--------|-------------|
| `regression_detected` | `"true"` when core exited `1` (a regression, or with `execute` a call that failed on the network; the report says which), otherwise `"false"`. Also `"false"` when core failed, so check the step's outcome too. |
| `report-path` | Path of a Markdown file with the same report as the job summary. When core could not compare, it holds the failed-run note, never core's error output (it can contain the RPC URL). The file is UTF-8, has `\n` line endings and ends with one newline. It is in the runner's temporary folder (or `report-dir`), outside the checkout, so it cannot be committed by accident. Each step gets its own file name. Empty when the Action stopped before core ran. |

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
      - uses: actions/upload-artifact@v4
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

## Examples

[`examples/`](examples/) has a workflow that builds, deploys and measures each commit's contract code (`measure-contract-code.yml` with `build-fixture.sh`), a single-contract workflow with a committed fixture, and a monorepo workflow that only runs when contract code changes.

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

## License

[MIT](LICENSE)
