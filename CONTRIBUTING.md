# Contributing to soroban-budget-action

## Local setup

1. Install Node.js 24 (CI and the Action's runtime, `runs.using: node24`, both use it).
2. Clone the repository and install the locked dependencies:
   ```bash
   npm ci
   ```
3. Check your environment:
   ```bash
   npm run lint      # oxlint; warnings fail it, as in CI
   npm test          # Jest via ts-jest; no network, GitHub and core are mocked
   npm run build     # ncc bundles src/ into dist/index.js
   ```

The Action runs `soroban-budget-core`, which lives in its own repository. To try the Action against real measurements, follow the [setup page](https://budgetgate.github.io/docs/action/setup), which builds core from source.

## Dev container

`.devcontainer/` holds a container with the tools CI and the examples use, so you do not have to install them: Node 24, Rust 1.100.1 with the `wasm32v1-none` target, Stellar CLI 28.1.0, jq and ShellCheck. Open the folder in VS Code with the Dev Containers extension, or in a GitHub Codespace, and it builds the image and runs `npm ci`. Then run every check a pull request gets:

```bash
scripts/devcontainer-check.sh            # lint, build and dist/ comparison, tests, file checks, ShellCheck, core contract
scripts/devcontainer-check.sh --offline  # the same without core_contract.mjs, which downloads core
```

The image is pinned by digest and each download by version and SHA-256 in `.devcontainer/Dockerfile`; Dependabot proposes new image digests. The container holds no keys or tokens: to deploy with the examples or push, add your own credentials inside it. The script also runs outside the container, with whatever tools are installed.

## Report pictures

The README shows real reports from [`BudgetGate/budgetgate-action-test`](https://github.com/BudgetGate/budgetgate-action-test) as pictures in `docs/images/`, a light and a dark one each. When the report changes, make them again from a newer run:

1. Pick the report comments in the test repository's pull requests, and put their comment and run IDs in `SOURCES` in `scripts/report-pictures.mjs`.
2. Run `node scripts/report-pictures.mjs` (it needs Google Chrome or Chromium; set `CHROME` to its path if it is not found). It fetches each comment, renders it with GitHub's Markdown API and photographs it in GitHub's light and dark colours.
3. Update the links and the alt text in the README to the new runs and numbers, and commit the PNG files. A new file name must be added to `.github/allowed-binaries.txt`, or the malware scan fails.

## Report preview (#209)

`node scripts/report-preview.mjs` runs the committed `dist/` with a stub core and the stored fixtures in `__tests__/fixtures/` (see `__tests__/fixtures/reports/README.md` for where they come from). It prints the reports for pass, regression, new functions, no baseline, failed run and execution as Markdown; `--out <dir>` writes one file per case. CI's `report-preview` job puts them in the job summary and shows a diff against the base branch, without a token or secret, so it works on pull requests from forks.

## Generated docs tables (#210)

The inputs and outputs tables in the README are generated from `action.yml`:

```bash
node .github/scripts/docs_tables.mjs --write README.md   # update the marked blocks
node .github/scripts/docs_tables.mjs --check README.md   # what CI runs
```

The docs site can copy the script and run it on its own Markdown files with the same `<!-- inputs-table:start -->` / `<!-- outputs-table:start -->` markers, or use `--stdout`. Text outside the markers is left alone, so longer explanations stay next to the table.

## `dist/` must match `src/`

`action.yml` runs the committed `dist/index.js`, not `src/`, and that file loads other files ncc writes next to it (a chunk such as `835.index.js`). After any change under `src/`, or to a runtime dependency (Dependabot's runtime update PRs included):

1. Run `npm run build`.
2. Commit all of `dist/` in the same PR (`git add dist`): `index.js`, any chunks, and `licenses.txt`, the licenses of the bundled packages. If a build stops writing a file, delete it too.

CI rebuilds `dist/` and fails if any file in it is changed, added or missing compared with the commit. The `windows-tests` job only runs the tests on Windows; it never builds or checks `dist/`. A build made on Windows can differ from CI's Linux build. When the check fails, the run uploads its own build as the `dist` artifact: download it with `gh run download <run-id> -n dist -D dist` and commit those files.

### ESM-only dependencies

`dist/` is a CommonJS bundle. A runtime dependency that only ships an ES module cannot be required from it, and ncc then bundles a "Cannot find module" stub in its place, with every other check green: `@actions/cache` 6.x did that (A5), and so did the `@actions/*` majors (A21). That is why `package.json` keeps them at their last CommonJS majors. CI's `build-and-test` job runs `node .github/scripts/check_commonjs.mjs` after the build: it fails when an installed runtime dependency has no entry CommonJS can load, when `dist/index.js` cannot be required, or when a file in `dist/` has such a stub. When it fails, keep the dependency at its last CommonJS version (Dependabot's ignore list already does that for the known majors).

## Rules for changes

- **Measurement belongs in core.** This repo runs the core binary and reports its result. Do not reimplement diffing, thresholds or RPC calls here.
- **Regression comes from core's exit code:** `0` pass, `1` regression, `2` error. Do not parse the Markdown report to decide.
- **Inputs and outputs** go through `@actions/core`; fail the step with `core.setFailed`. Never log the token. After every test, `__tests__/helpers/token-sweep.ts` checks that the test token reached none of the mocked logs, outputs, core's argv, comments or files; `github.getOctokit(token)` is the one allowed use.
- **One PR comment.** The Action updates the comment carrying the hidden marker `<!-- budgetgate-report -->` instead of posting a new one.
- **Tests** mock `@actions/exec`, `@actions/cache`, `@actions/tool-cache` and the GitHub client. No live network in tests. Build expected paths with `path.join` so tests pass on any OS. To find uncovered lines in `src/`, run `npm test -- --coverage`.
- **Where tests go:** one file per area in `__tests__/`: `run` (exit codes and errors), `binary`, `execute`, `baseline`, `comment` and `history`, each `.test.ts`. Add a test to the file for its area, or a new file for a new area. Shared mocks are in `__tests__/helpers/mocks.ts`, and `helpers/setup.ts` resets them before each test. Tests run in random order, so none may rely on another; repeat an order with `npm test -- --seed=<seed>`.
- **CI also runs** `node .github/scripts/core_contract.mjs`, which checks core's flags and exit codes against the real release named in the README, and the committed `dist/` with `uses: ./` and the fake core in `__tests__/e2e/` on Linux, macOS and Windows.
- **Strict TypeScript.** No `any` without a comment saying why.
- **Dependencies:** check whether an existing `@actions/*` package already does the job before adding one, and say why in the PR.

## Weekly core canary

The `core-canary.yml` workflow builds `soroban-budget-core` from `main` every Monday and runs this Action against its fixtures on testnet. It never blocks pull requests. When it fails, check the run log: a core build failure points at core, an Action exit code 1 points at a regression in core or the Action, and exit code 2 points at wiring. Fix on `main` of the affected repo and re-run the workflow.

## Runtime advisories

`npm audit --omit=dev` checks the dependencies bundled into `dist/`: the code users run. It blocks a release (the Release workflow's `check` job, together with `npm audit signatures` and the malware scan), and the weekly Release audit workflow runs it on the newest release and on `main`, saying which of the two is affected. When it finds an advisory:

1. Bump the dependency (merge Dependabot's runtime update PR, or update `package-lock.json` yourself). Never lower `--audit-level`, allowlist the advisory or add `continue-on-error`.
2. Rebuild and commit `dist/` in the same PR (see above).
3. When the release is affected, release a new version once the fix is on `main`.
4. Move the pins in the README and `examples/` to that version.

If only `main` is affected, users of the release are not: fix it before the next release.

## Version pins

The README, `action.yml` and `examples/` pin a core release (`binary-version`) and an Action release (`@vX.Y.Z`). The `pin-check.yml` workflow runs `bash .github/scripts/pin_check.sh` every Wednesday and on pull requests that change those files. It fails with one line per stale pin, naming the file and line. Core pins are compared with core's latest release. Action pins are compared with the newest `vX.Y.Z` tag of this repository, so they only have to move after the maintainer has pushed the tag. When preparing release notes, run the script and move every pin it names in the same PR. An "API error" line means GitHub's API could not be read, not that a pin is stale: re-run the workflow.

## Malware scan

Every PR is scanned with ClamAV, dependencies included. `python3 .github/scripts/check_files.py` also rejects what a virus scanner can miss:

- hidden characters that make code read differently from what runs;
- programs, archives and other binary files. An image or font that belongs here must be listed in `.github/allowed-binaries.txt`;
- symbolic links, submodules, and editor or agent settings that can run commands when the folder is opened (`.vscode/`, `.cursor/`, `.claude/`, `.mcp.json`);

## Releasing

1. Update `package.json`, `package-lock.json`, and `CHANGELOG.md` with a non-empty `## [vX.Y.Z]` section on `main`.
2. Run `node .github/scripts/check_changelog.mjs` (and `node .github/scripts/check_changelog.mjs --dry-run` to preview the release notes).
3. Wait for `main` checks to pass, then tag the `main` commit (`git tag vX.Y.Z && git push origin vX.Y.Z`).
4. If a tag was pushed to the wrong commit, delete it locally and remotely (`git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z`), then re-tag the right commit on `main`.
- an npm package that does not come from the npm registry under its own name, or any setting in `.npmrc` other than `ignore-scripts=true`. That setting stops dependencies from running code on your computer while they are installed; `npm test` and `npm run` still work.

A passing scan is not proof that a change is safe, so reviewers still read every line, above all changes to `.github/`, scripts and lockfiles.

## Submitting a PR

- Base your branch on `main`.
- Link the issue it resolves (`Closes #<n>`), and keep the change to that issue.
- Say in the PR what you ran and what you saw.
- If you change inputs, outputs or the PR comment, update `action.yml` and the README together, and open a matching PR in [BudgetGate/docs](https://github.com/BudgetGate/docs). Link the two.

## Lint rules

`.oxlintrc.json` turns two rules off for `__tests__/` only: `no-import-assign`, because the tests replace `@actions/core.summary` and `@actions/github.context` with `Object.defineProperty` to mock them, and `jest/no-conditional-expect`, because table-driven tests assert different outcomes per row. Both stay on for `src/`.

## Running the Action locally

Use `node scripts/run-local.mjs` to execute the Action against the committed
`dist/index.js` bundle on a sample pull-request or push event. The script
defaults to `sample-events/pull_request.json`; pass `--push` to use the push
event instead. Override inputs with `--input key=value`. No build step is
required because the bundle is checked in.

## Checking workflows and examples

Run `actionlint` and the workflow input/pinning check locally before opening a PR:

```bash
actionlint .github/workflows/*.yml examples/*.yml
node .github/scripts/check_workflow_inputs.mjs
```
