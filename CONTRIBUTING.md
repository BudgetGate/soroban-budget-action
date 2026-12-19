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

## `dist/` must match `src/`

`action.yml` runs the committed `dist/index.js`, not `src/`, and that file loads other files ncc writes next to it (a chunk such as `835.index.js`). After any change under `src/`, or to a runtime dependency (Dependabot's runtime update PRs included):

1. Run `npm run build`.
2. Commit all of `dist/` in the same PR (`git add dist`): `index.js`, any chunks, and `licenses.txt`, the licenses of the bundled packages. If a build stops writing a file, delete it too.

CI rebuilds `dist/` and fails if any file in it is changed, added or missing compared with the commit. A build made on Windows can differ from CI's Linux build. When the check fails, the run uploads its own build as the `dist` artifact: download it with `gh run download <run-id> -n dist -D dist` and commit those files.

## Rules for changes

- **Measurement belongs in core.** This repo runs the core binary and reports its result. Do not reimplement diffing, thresholds or RPC calls here.
- **Regression comes from core's exit code:** `0` pass, `1` regression, `2` error. Do not parse the Markdown report to decide.
- **Inputs and outputs** go through `@actions/core`; fail the step with `core.setFailed`. Never log the token.
- **One PR comment.** The Action updates the comment carrying the hidden marker `<!-- budgetgate-report -->` instead of posting a new one.
- **Tests** mock `@actions/exec`, `@actions/cache`, `@actions/tool-cache` and the GitHub client. No live network in tests. Build expected paths with `path.join` so tests pass on any OS.
- **Where tests go:** one file per area in `__tests__/`: `run` (exit codes and errors), `binary`, `execute`, `baseline`, `comment` and `history`, each `.test.ts`. Add a test to the file for its area, or a new file for a new area. Shared mocks are in `__tests__/helpers/mocks.ts`, and `helpers/setup.ts` resets them before each test. Tests run in random order, so none may rely on another; repeat an order with `npm test -- --seed=<seed>`.
- **CI also runs** `node .github/scripts/core_contract.mjs`, which checks core's flags and exit codes against the real release named in the README, and the committed `dist/` with `uses: ./` and the fake core in `__tests__/e2e/` on Linux, macOS and Windows.
- **Strict TypeScript.** No `any` without a comment saying why.
- **Dependencies:** check whether an existing `@actions/*` package already does the job before adding one, and say why in the PR.

## Weekly core canary

The `core-canary.yml` workflow builds `soroban-budget-core` from `main` every Monday and runs this Action against its fixtures on testnet. It never blocks pull requests. When it fails, check the run log: a core build failure points at core, an Action exit code 1 points at a regression in core or the Action, and exit code 2 points at wiring. Fix on `main` of the affected repo and re-run the workflow.

## Malware scan

Every PR is scanned with ClamAV, dependencies included. `python3 .github/scripts/check_files.py` also rejects what a virus scanner can miss:

- hidden characters that make code read differently from what runs;
- programs, archives and other binary files. An image or font that belongs here must be listed in `.github/allowed-binaries.txt`;
- symbolic links, submodules, and editor or agent settings that can run commands when the folder is opened (`.vscode/`, `.cursor/`, `.claude/`, `.mcp.json`);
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
