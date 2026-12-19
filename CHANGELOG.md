# Changelog

All notable changes to the Budget Gate GitHub Action. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Releases are exact tags ([releases](https://github.com/BudgetGate/soroban-budget-action/releases)); there is no moving `v0` tag, so pin a version such as `@v0.2.4`. Changes to `examples/` are listed with the release they shipped next to, although examples are not part of the Action's code.

## [Unreleased]

### Added
- Outputs `snapshot-path` (absolute path of the compared snapshot), `snapshot-commit`, `snapshot-network`, `snapshot-schema-version` and `snapshot-functions`, set as soon as core finishes and empty when it failed (#112).
- Outputs `baseline-source` (`file`, `base-commit`, `release`, `cache`, `cache-other-commit`, `none` or `unusable`), `baseline-commit`, `baseline-generated-at` and `baseline-age-days`, and the input `require-baseline` (default `false`), which fails the step when there is no real baseline. A baseline whose `schema_version` core does not read is now compared as an empty one (`unusable`, every function new, with a note) instead of failing the run with exit 2 (#113).

### Changed
- The log is grouped into Download core, Baseline, Measurement, Report and Saving, each decision says why in plain words, and the result is the last line, outside the groups. With step debugging on, it shows the event, the base commit, the cache keys tried and how each input was read, never the token or the RPC URL. The job summary ends with the time of each phase (#148).
- The report's first line states the result in words with a symbol (`✅ Budget Gate: Passing`, `❌ Regression detected`, `❌ Check failed`, `⚠️ Run failed`), so it shows in email notifications and to screen readers, and the comment no longer loads a badge from img.shields.io unless the new input `status-badge` is `true`. The log's last line and the step's failure annotation use the same words (#151).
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
