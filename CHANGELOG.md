# Changelog

All notable changes to the Budget Gate GitHub Action. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Releases are exact tags ([releases](https://github.com/BudgetGate/soroban-budget-action/releases)); there is no moving `v0` tag, so pin a version such as `@v0.2.4`. Changes to `examples/` are listed with the release they shipped next to, although examples are not part of the Action's code.

## [Unreleased]

### Added
- The report of a pull request that finds no baseline now welcomes the user, says this is expected and that the check passes, and says that a run of the workflow on a push to the default branch creates the baseline. When the workflow file has no push trigger it gives the lines to add; when an earlier run of the workflow on the default branch succeeded (read with `actions: read`, otherwise unknown) the note is about a lost cache instead of a first run. A cached baseline that was rejected as invalid gets its own "No usable baseline" note (#200).
- A pull request opened by Dependabot is recognised: the log says GitHub gives its run a read-only token, and a refused comment gets a warning that names the `pull-requests: write` permission and Dependabot secrets. The report still goes to the job summary and the result does not change. The README explains how to allow the comment.
- On a pull request that adds or removes functions, the report starts with one line naming them (up to five of each, then a count), with each new function's `pct_of_network_cap` from the snapshot. It reads only the two snapshot files, never judges a cost, does not change the result, and is left out when the baseline is empty.
- Outputs `snapshot-path` (absolute path of the compared snapshot, `.budgetgate/snapshot-<scope>.json` for a fixture run), `snapshot-commit`, `snapshot-network` and `snapshot-schema-version`, set as soon as core finishes and empty when it failed; the number of functions stays `functions_measured` (#112).
- Outputs `baseline-source` (`file`, `base-commit`, `release`, `cache`, `cache-other-commit`, `history`, `none` or `unusable`), `baseline-commit`, `baseline-generated-at` and `baseline-age-days`, and the input `require-baseline` (default `false`), which fails the step with `result` `error` when there is no real baseline. A baseline whose `schema_version` core does not read is now compared as an empty one (`unusable`, every function new, with a note) instead of failing the run with exit 2. `baseline_found` is derived from `baseline-source` (#113).
- Inputs are checked before anything is downloaded or run: a `binary-version` that is not a release version (for example `v0.2.3`), a missing `fixture-path`, or a missing `new-path` / `new.json` fails the step with a message naming the input; `rpc-url` without `fixture-path`, and a `baseline-path` that is not a file, warn. The log says when `binary-path` wins over `binary-version` (#68).
- A binary downloaded with `binary-version` is run once with `--help` before it measures anything; one the runner cannot execute fails the step, naming the asset and pointing at `binary-path`, instead of failing later as a core error with a failed-run comment (#67).
- The measured snapshot is checked against core's `SCHEMA.md` before it is saved as the baseline or added to the history: an unsupported `schema_version`, no functions, a missing or repeated name, or a metric that is not a number skips the save with a warning, and the run's result does not change. Fewer than half of the baseline's functions is saved with a warning naming both numbers. A restored cached baseline gets the same check, and a damaged `history.json` is never overwritten (#199).
- Threshold inputs `max-delta-pct`, `cap-warning-pct`, `fail-on-cap-warning` and `max-cpu-increase`, `max-read-bytes-increase`, `max-write-bytes-increase`, `max-read-entries-increase`, `max-write-entries-increase`, passed to core as the flags of the same name in both modes. Empty passes nothing, so core's defaults apply; the PR comment lists the thresholds that were set (#62).
- Outputs `result` (`pass`, `regression`, `skipped` or `error`, set on every run including invalid inputs), `functions_measured`, `baseline_found` and `regression_accepted`. `regression_detected` is unchanged. Output names and values are now documented as stable, with the rule for changing them, and `examples/use-result.yml` reads `result` in a second job (#110).
- Input `collapse-report` (`auto`, `always`, `never`; default `auto`): a passing report with more than 30 table lines is folded in `<details>` in the PR comment, with the status, the number of compared functions and every note above the fold. A failing report stays open, and the job summary is never folded (#115).
- Input `annotations` (default `true`): one error annotation per run, on the committed fixture file for a regression, or without a file for a failed run, and never with core's stderr (#114).
- When the cache has no baseline and `history-branch` is set, a pull request compares against the base commit's snapshot in `history.json` on that branch, else its newest snapshot, and the comment says which. A missing or unreadable history, or a snapshot without `schema_version` and `functions`, falls through to the empty baseline with a warning (#61).
- A missing token permission is explained: a 403 names the permission and gives the complete `permissions:` block for the features that are on, a token given through `github-token` and the read-only setting get their own message, and a pull request from a fork skips the comment, label and check run instead of failing to write them. The README lists every feature's permission (#123).
- Inputs `comment-header` and `comment-footer` (or `-file`, read from the base commit on a pull request): your own Markdown around the report, with placeholders and sections for passing, failing and failed runs. The report keeps priority over the length limit, and names from a fixture can no longer mention anybody (#120).
- Output `report-path`: a UTF-8 Markdown file with the same report as the job summary, or the failed-run note when core could not compare, in the runner's temporary folder with one name per step. Input `report-dir` chooses another folder outside the checkout (#111).
- Input `fail-on-regression` (default `true`): `false` reports a regression as a warning, with a note in the comment, and passes the step; `regression_detected` is still `true`, and a run that cannot compare still fails (#108).
- Inputs `part-name`, `combine-parts` and `expected-parts`: parallel jobs write parts, and one job combines them into one comment and summary with the worst result, parts ordered by name, passing parts folded, missing parts shown, and the size limit respected (#212).
- Input and output `benchmark-path`: the measurements as a `{ name, unit, value }` list for benchmark tracking tools such as github-action-benchmark, leaving out values core did not report, with an example workflow (#214).
- A note in the report when a pull request changes Rust files but a committed fixture is unchanged, so it still calls an old deployment; input `stale-fixture-note` turns it off (#213).
- Workflow `pin-check.yml`: fails weekly, and on pull requests that change a pin, when a documented core or Action version pin is behind the latest release (#80).

### CI
- `build-and-test` checks that the CommonJS bundle can load every runtime dependency (`.github/scripts/check_commonjs.mjs`): installed metadata with no CommonJS entry, a `dist/index.js` that cannot be required, or an ncc "Cannot find module" stub in any `dist/` file fails it (#73).

### Fixed
- `regression_detected` is `false` on every run that fails before core reports, and stays `true` when something fails after core found a regression (#69).
- Events without a base commit (schedule, manual runs, releases, the first push of a branch or tag) compare against the measured commit's own baseline instead of any commit's (#66).
- Core's stdout and stderr are decoded with a `StringDecoder` per stream, so an emoji split across two output chunks no longer turns into U+FFFD in the comment or failure message (#63).
- A report longer than GitHub's 65,536-character comment limit is cut at a row boundary, with a note linking the run whose job summary has the full report, so the comment is still posted and updated in place (#64).

### Changed
- The log is grouped into Download core, Baseline, Measurement, Report and Saving, each decision says why in plain words, and the result is the last line, outside the groups. With step debugging on, it shows the event, the base commit, the cache keys tried and how each input was read, never the token or the RPC URL. The job summary ends with the time of each phase (#148).
- The report's first line states the result in words with a symbol (`✅ Budget Gate: Passing`, `❌ Regression detected`, `❌ Check failed`, `⚠️ Run failed`, `⏭️ Skipped`) in the report's `language`, so it shows in email notifications and to screen readers, and the comment no longer loads a badge from img.shields.io unless the new input `status-badge` is `true`. The log's last line and the step's failure message use the same words (#151).
- `history.json` is written compactly, one snapshot per line, instead of indented: about 39% smaller (775 KB instead of 1.25 MB for 200 snapshots of 20 functions), under the Contents API's 1 MB limit. Existing files are converted on the next write; readers need no change. `scripts/history-stats.mjs` prints a history's size, snapshot count and largest functions (#193).
- Each measurement has its own baseline cache entries (`budgetgate-baseline-<scope>-<sha>`, the scope named from `fixture-path`, else `new-path`), and a fixture run writes its snapshot to `.budgetgate/snapshot-<scope>.json`, so two Budget Gate steps in one workflow no longer overwrite each other's snapshot or baseline. Entries saved before this change are not used; the first pull request after upgrading may report no baseline, until the next default-branch push (#65).
- `isDefaultBranchPush` no longer treats scheduled or manual runs as pushes: baselines and history are written on pushes by default; `save-on` selects other events on purpose.

## [v0.2.4] - 2026-12-16

### Fixed
- `semver` 6.3.2 in the bundled `@actions/cache` and `@actions/tool-cache` (GHSA-rfgr-cjwv-66j6, moderate: slow parsing of crafted version ranges).

## [v0.2.3] - 2026-12-02

### Added
- `execute` input: runs core with `--execute`, which submits each measured call and fails the step when one fails on the network. Needs core 0.2.6 or later and the source account's key in `BUDGET_GATE_SECRET_KEY`. The badge then reads "Check Failed" (#99).
- Every run writes the report, or the failed-run note, to the job summary (#92).

### Fixed
- A pull request could pass its own check by committing a `baseline.json`, a `./budget-core` binary or a `new-path` snapshot. On a pull request, a committed baseline is now read from the base commit, a baseline the PR adds is ignored, and a committed binary or `new-path` snapshot fails the step (#92).
- Only the Action's own comment is updated, never another comment that carries the marker (#92).
- Pull requests from forks get a read-only token; a comment that cannot be posted now only warns instead of failing the check (#92).
- `rpc-url` is masked in the log (#92).
- The comment says when the cached baseline comes from a different commit than the pull request's base (#92).
- `history.json` over 1 MB keeps growing, and two default-branch runs writing it at once no longer lose a snapshot (#92).
- A thrown non-`Error` value fails the step instead of ending it green (#92).
- `fast-xml-parser` 5.12.1 in the bundled `@actions/cache` (#97).

### Examples
- `measure-contract-code.yml` and `build-fixture.sh` build and deploy each commit's own contract code before measuring (#44), with constructors, arguments and several contracts (#50), stable contract ID order (#51), extra funded accounts (#53), safe deploy retries (#54), shell-like argument splitting (#55), an optional funded key (#58) passed on pushes only (#94), entries built with `jq` (#94), a working SHA-pinned stellar CLI (#96), and the run key passed on for `execute` (#99).

## [v0.2.2] - 2026-10-29

### Added
- `binary-version` downloads the runner's core binary on Linux, macOS and Windows, on x64 and arm64 (#40).

### Fixed
- Windows runners restore the baseline cached by a Linux run; they used to compare against an empty one (#41).

## [v0.2.1] - 2026-10-29

### Security
- Runtime dependencies moved to `@actions/core` 2, `exec` 2, `tool-cache` 3 and `github` 8, clearing 12 runtime advisories (2 high) bundled into `dist/` (#32).

### Fixed
- Every file `ncc` writes is committed, and CI fails when `dist/` differs from a fresh build (#34).

## [v0.2.0] - 2026-10-28

First release: runs soroban-budget-core on a fixture or an existing snapshot, decides pass or regression from core's exit code, keeps the baseline in the Actions cache (saved on every default-branch push), posts one PR comment that is updated on each push and replaced by a "latest run failed" note when core errors, and with `history-branch` appends each default-branch snapshot to `history.json` for the dashboard. `binary-version` downloads a checksum-verified core release (Linux x64 only).

[v0.2.4]: https://github.com/BudgetGate/soroban-budget-action/releases/tag/v0.2.4
[v0.2.3]: https://github.com/BudgetGate/soroban-budget-action/releases/tag/v0.2.3
[v0.2.2]: https://github.com/BudgetGate/soroban-budget-action/releases/tag/v0.2.2
[v0.2.1]: https://github.com/BudgetGate/soroban-budget-action/releases/tag/v0.2.1
[v0.2.0]: https://github.com/BudgetGate/soroban-budget-action/releases/tag/v0.2.0
