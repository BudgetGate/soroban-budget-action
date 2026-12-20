# Architecture

The Action is the GitHub layer of Budget Gate. Measurement, comparison and thresholds live in [soroban-budget-core](https://github.com/BudgetGate/soroban-budget-core); how the parts fit together is in [core's ARCHITECTURE.md](https://github.com/BudgetGate/soroban-budget-core/blob/main/ARCHITECTURE.md). This repository does not reimplement any of it: it runs core and reports what core says.

## One run

`run()` in `src/run.ts`, bundled with the other modules by `ncc` into the committed `dist/` (GitHub runs actions from committed code).

1. **Get core.** With `binary-version`, download the runner's binary from that core release (`budget-core-<os>-<arch>`), check it against the release's `SHA256SUMS`, and cache it with `@actions/tool-cache`. With `binary-path`, use that binary. On a pull request, a binary committed in the repository fails the step, since the pull request could replace it.
2. **Pick the baseline.** A file at `baseline-path` (on a pull request, read from the base commit), otherwise the snapshot in the Actions cache for the base commit or the most recent one, otherwise an empty baseline with a note.
3. **Run core** with `--baseline`, then `--fixture` (plus `--rpc-url`, `--output-json .budgetgate/snapshot-<scope>.json`, where the scope is 12 hex characters of the SHA-256 of `fixture-path`, `--commit-sha`, and `--execute` when `execute: true`) or `--new`, followed in both modes by the threshold flags whose inputs are set (`THRESHOLD_INPUTS` in `src/core-args.ts`, and `--fail-on-cap-warning` when it is `true`). Core inherits the step's environment, so `BUDGET_GATE_SECRET_KEY` never appears on the logged command line.
4. **Decide from the exit code only.** `0` pass, `1` regression (or, with `execute`, a call that failed on the network), anything else an error. The report text is never parsed.
5. **Report.** Write core's report to the job summary and to the pull request's one Budget Gate comment, found by a hidden marker and updated on every push. After a core error, the comment becomes a "latest run failed" note without core's stderr, which can contain the RPC URL.
6. **Save** on a push to the default branch: the measured snapshot becomes the cached baseline, and with `history-branch` it is appended to `history.json` on that branch through the GitHub API, for the dashboard.

## Modules

| File in `src/` | What it does |
|------|--------|
| `index.ts` | Entry point: calls `run()`. |
| `run.ts` | One run: reads the inputs, calls the modules below, sets the output and the step's result. |
| `core-binary.ts` | Downloads, checks and caches core for `binary-version`. |
| `core-release.ts` | Names of the release binaries and the checksum check. |
| `core-args.ts` | Builds core's command line. |
| `baseline.ts` | Picks the baseline and saves the next one. |
| `committed-files.ts` | Finds files the repository has committed and reads them from the base commit. |
| `comment.ts` | The pull request comment and the failed-run note. |
| `history.ts` | `history.json` on the history branch. |
| `errors.ts` | Recognises a 404 from the GitHub API. |

Imports go one way: `index.ts`, then `run.ts`, then the rest, which never import `run.ts`. `core-args.ts` and `core-release.ts` import no npm package and no other module, because CI's `core-contract` job loads them directly to check every flag and exit code against the core release named in the README.

## Key decisions

- **The exit code is the contract with core.** Keeping decisions out of the Markdown means a report format change can never turn a regression into a pass.
- **A pull request cannot choose what it is measured against.** Baselines, binaries and snapshots it commits are ignored or fail the step.
- **Cache and history failures warn, never fail.** They affect later runs, not this pull request's result.
- **Last CommonJS majors of `@actions/*`.** Their next majors are ESM-only and would not bundle into this build.
- **`examples/build-fixture.sh` deploys each commit's own contract**, so a pull request is measured on its code, not on a contract deployed earlier.
