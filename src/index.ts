import * as cache from '@actions/cache';
import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import * as tc from '@actions/tool-cache';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Hidden marker that identifies the Budget Gate report comment on a PR.
export const COMMENT_MARKER = '<!-- budgetgate-report -->';

// The Actions cache matches entries by their file paths as well as their key, so the baseline is
// always saved and restored at this one path. It uses '/' on every OS (Node and core accept it on
// Windows) so a baseline saved on a Linux runner matches on Windows.
export const BASELINE_CACHE_PATH = '.budgetgate/baseline.json';
// Without this, @actions/cache marks entries made on Windows as Windows-only and Windows runners
// never restore entries saved elsewhere. It changes nothing on Linux and macOS.
const CROSS_OS_CACHE = true;
export const BASELINE_CACHE_PREFIX = 'budgetgate-baseline-';

// Core releases publish one binary per platform and a SHA256SUMS file covering them (core's
// release.yml). Releases up to v0.2.1 only include budget-core-linux-amd64.
const CORE_OS: Record<string, string> = { linux: 'linux', darwin: 'darwin', win32: 'windows' };
const CORE_ARCH: Record<string, string> = { x64: 'amd64', arm64: 'arm64' };
const CORE_RELEASES = 'https://github.com/BudgetGate/soroban-budget-core/releases/download';

// coreAsset names the core release binary for a runner's os.platform() and os.arch().
export function coreAsset(platform: string, arch: string): string {
  const goos = CORE_OS[platform];
  const goarch = CORE_ARCH[arch];
  if (!goos || !goarch) {
    throw new Error(`binary-version has no core binary for ${platform}/${arch}: releases cover Linux, macOS and Windows on x64 and arm64. Build core and pass binary-path instead.`);
  }
  return `budget-core-${goos}-${goarch}${goos === 'windows' ? '.exe' : ''}`;
}

// verifyChecksum checks a downloaded file against its line in a SHA256SUMS file
// (`<sha256>  <name>` per line, as written by sha256sum).
export function verifyChecksum(filePath: string, sums: string, name: string): void {
  const line = sums.split('\n').map((l) => l.trim().split(/\s+/)).find((parts) => parts[1] === name);
  if (!line) {
    throw new Error(`SHA256SUMS has no entry for ${name}`);
  }
  const actual = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  if (actual !== line[0].toLowerCase()) {
    throw new Error(`Checksum mismatch for ${name}: expected ${line[0]}, got ${actual}`);
  }
}

// A baseline with no functions: core then reports every function as new.
const EMPTY_BASELINE = '{"schema_version":"2.0","functions":[]}\n';

interface Baseline {
  path: string;
  // Shown at the top of the PR comment when the baseline is not a real one.
  note?: string;
}

// Where the base commit's copy of a committed baseline file is written on pull requests.
export const BASE_BASELINE_PATH = '.budgetgate/base-baseline.json';

// trackedPath returns the repository-relative path of a file committed in the checkout, or
// undefined when git does not track it (a file an earlier step wrote) or there is no checkout.
async function trackedPath(file: string): Promise<string | undefined> {
  try {
    const { exitCode, stdout } = await exec.getExecOutput('git', ['ls-files', '--error-unmatch', '--full-name', '--', file], { ignoreReturnCode: true, silent: true });
    return exitCode === 0 ? stdout.trim().split('\n')[0] : undefined;
  } catch {
    return undefined;
  }
}

// fileAtCommit returns a file's contents at a commit, or undefined when it does not exist there.
async function fileAtCommit(token: string, filePath: string, ref: string): Promise<string | undefined> {
  const octokit = github.getOctokit(token);
  try {
    const response = await octokit.rest.repos.getContent({ ...github.context.repo, path: filePath, ref, mediaType: { format: 'raw' } });
    // With the raw media type a file arrives as a string; a directory still arrives as JSON.
    const data: unknown = response.data;
    if (typeof data !== 'string') {
      throw new Error(`${filePath} at ${ref.substring(0, 7)} is not a file`);
    }
    return data;
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
}

// rejectPullRequestFile fails when a file that decides the result is committed, since a pull
// request can then change it: a baseline in --new mode, or the core binary. On other events the
// code has been merged, so it is trusted.
async function rejectPullRequestFile(file: string, what: string, instead: string): Promise<void> {
  if (github.context.payload.pull_request && await trackedPath(file)) {
    throw new Error(`${what} ${file} is committed in the repository, so a pull request could change it and pass its own check. ${instead}`);
  }
}

// resolveBaseline picks the baseline to compare against: a file at baseline-path if it exists,
// else the snapshot cached from the base branch, else an empty baseline with a visible note.
// On a pull request a committed baseline file is read from the base commit, since the pull
// request could edit it; a file written by an earlier step (not committed) is used as it is.
async function resolveBaseline(baselinePath: string, token: string): Promise<Baseline> {
  if (!fs.existsSync(baselinePath)) {
    return resolveCachedBaseline(baselinePath);
  }
  const pr = github.context.payload.pull_request;
  const tracked = pr ? await trackedPath(baselinePath) : undefined;
  if (!pr || !tracked) {
    core.info(`Using baseline file ${baselinePath}.`);
    return { path: baselinePath };
  }

  const baseSha: string = pr.base?.sha ?? '';
  const baseCopy = baseSha ? await fileAtCommit(token, tracked, baseSha) : undefined;
  if (baseCopy !== undefined) {
    fs.mkdirSync(path.dirname(BASE_BASELINE_PATH), { recursive: true });
    fs.writeFileSync(BASE_BASELINE_PATH, baseCopy);
    core.info(`Using ${baselinePath} from the base commit ${baseSha.substring(0, 7)}.`);
    if (baseCopy === fs.readFileSync(baselinePath, 'utf8')) {
      return { path: BASE_BASELINE_PATH };
    }
    return {
      path: BASE_BASELINE_PATH,
      note: `> **This pull request changes \`${baselinePath}\`.** It is compared against the base branch's copy; the new baseline applies once it is merged.`,
    };
  }

  core.warning(`${baselinePath} is not in the base commit, so a baseline added by this pull request is not used.`);
  const cached = await resolveCachedBaseline(baselinePath);
  const added = `> **This pull request adds \`${baselinePath}\`.** A baseline added by a pull request is not used until it is merged.`;
  return { path: cached.path, note: cached.note ? `${added}\n\n${cached.note}` : added };
}

// resolveCachedBaseline restores the snapshot cached from the base branch, or writes an empty
// baseline with a visible note.
async function resolveCachedBaseline(baselinePath: string): Promise<Baseline> {
  const pr = github.context.payload.pull_request;
  const baseSha: string = pr?.base?.sha ?? github.context.payload.before ?? '';
  const exactKey = `${BASELINE_CACHE_PREFIX}${baseSha}`;
  try {
    const key = await cache.restoreCache([BASELINE_CACHE_PATH], exactKey, [BASELINE_CACHE_PREFIX], undefined, CROSS_OS_CACHE);
    if (key) {
      core.info(`Restored baseline from cache entry ${key}.`);
      if (key === exactKey) {
        return { path: BASELINE_CACHE_PATH };
      }
      // The prefix fallback picks the newest baseline of any commit, for example after GitHub
      // evicted the base commit's entry. Its deltas include every change since that commit.
      core.warning(`No baseline was cached for ${baseSha ? `commit ${baseSha.substring(0, 7)}` : 'this run'}; comparing against ${key} instead.`);
      return {
        path: BASELINE_CACHE_PATH,
        note: `> **Baseline from another commit:** nothing was cached for ${baseSha ? `the base commit (\`${baseSha.substring(0, 7)}\`)` : 'this run'}, so this compares against the newest cached baseline (\`${key.substring(BASELINE_CACHE_PREFIX.length, BASELINE_CACHE_PREFIX.length + 7)}\`). Changes made between the two commits show up in the deltas too.`,
      };
    }
    core.warning(`No baseline file at ${baselinePath} and no cached baseline. Every function will show as new.`);
  } catch (e) {
    core.warning(`Could not restore the cached baseline: ${e}. Every function will show as new.`);
  }

  fs.mkdirSync(path.dirname(BASELINE_CACHE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_CACHE_PATH, EMPTY_BASELINE);
  return {
    path: BASELINE_CACHE_PATH,
    note: `> **No baseline found** (no \`${baselinePath}\` and nothing cached from the base branch), so every function is shown as 🆕 NEW. A baseline is saved when this workflow runs on the default branch.`,
  };
}

// saveBaseline caches the snapshot that was just compared as the baseline for this commit.
async function saveBaseline(snapshotPath: string): Promise<void> {
  try {
    if (path.resolve(snapshotPath) !== path.resolve(BASELINE_CACHE_PATH)) {
      fs.mkdirSync(path.dirname(BASELINE_CACHE_PATH), { recursive: true });
      fs.copyFileSync(snapshotPath, BASELINE_CACHE_PATH);
    }
    const key = `${BASELINE_CACHE_PREFIX}${github.context.sha}`;
    const cacheId = await cache.saveCache([BASELINE_CACHE_PATH], key, undefined, CROSS_OS_CACHE);
    core.info(`Saved baseline to cache entry ${key} (id ${cacheId}).`);
  } catch (e) {
    core.warning(`Failed to save baseline cache: ${e}`);
  }
}

interface IssueComment {
  id: number;
  body?: string | null;
  user?: { login: string; type: string } | null;
}

// ownCommentMatcher matches the comments this Action may update. Anyone can post the marker, so a
// comment counts only when the token's own identity wrote it: the user behind a personal token,
// or, for the workflow's token (which cannot look itself up), a bot account.
async function ownCommentMatcher(octokit: ReturnType<typeof github.getOctokit>): Promise<(c: IssueComment) => boolean> {
  try {
    const { data } = await octokit.rest.users.getAuthenticated();
    return (c) => c.user?.login === data.login;
  } catch {
    return (c) => c.user?.type === 'Bot';
  }
}

// upsertReportComment keeps one report per PR: it updates this Action's comment that carries the
// marker, or creates it.
async function upsertReportComment(token: string, body: string): Promise<void> {
  const pr = github.context.payload.pull_request;
  if (!pr) {
    return;
  }
  const octokit = github.getOctokit(token);
  const issue = {
    owner: github.context.repo.owner,
    repo: github.context.repo.repo,
    issue_number: pr.number,
  };
  const comments = await octokit.paginate(octokit.rest.issues.listComments, { ...issue, per_page: 100 });
  const isOwn = await ownCommentMatcher(octokit);
  // Typed by hand: ncc's TypeScript 5.9 build no longer infers paginate's element type.
  const existing = comments.find((c: IssueComment) => c.body?.includes(COMMENT_MARKER) && isOwn(c));
  if (existing) {
    await octokit.rest.issues.updateComment({ owner: issue.owner, repo: issue.repo, comment_id: existing.id, body });
    core.info(`Updated PR comment ${existing.id}.`);
  } else {
    await octokit.rest.issues.createComment({ ...issue, body });
    core.info('Posted PR comment.');
  }
}

// failedRunComment replaces the report after core could not compare, so the PR does not keep
// showing an earlier result. Core's error text stays in the run log: it can include the RPC URL.
export function failedRunComment(exitCode: number): string {
  const { serverUrl, repo, runId } = github.context;
  const runUrl = `${serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${runId}`;
  return `${COMMENT_MARKER}\n### 📊 Soroban Resource Budget Report\n\n![BudgetGate Status](https://img.shields.io/badge/BudgetGate-Run%20Failed-lightgrey)\n\n**The latest run failed:** soroban-budget-core exited with code ${exitCode} and did not produce a report. Any earlier report for this PR is out of date. See the [workflow run](${runUrl}) for the error.\n\n*Generated by BudgetGate*`;
}

// The history file the dashboard reads: {"snapshots": [...]} with the oldest snapshot first.
export const HISTORY_FILE = 'history.json';
// Older snapshots are dropped so the file stays small enough to fetch from a browser.
export const HISTORY_LIMIT = 200;

function isNotFound(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { status?: unknown }).status === 404;
}

// appendToHistory adds the snapshot to HISTORY_FILE on the history branch. A missing branch is
// created with no parent commit, so it shares no history with the code branches.
async function appendToHistory(token: string, branch: string, snapshotPath: string): Promise<void> {
  const snapshot: unknown = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  // Two default-branch runs can write at once. The loser's write is rejected (409 for a stale
  // file sha, 422 for a branch that now exists), so it reads the history again and retries.
  for (let attempt = 1; ; attempt++) {
    try {
      await writeHistory(token, branch, snapshot);
      return;
    } catch (e) {
      if (!isWriteConflict(e) || attempt >= HISTORY_WRITE_ATTEMPTS) throw e;
      core.info(`${HISTORY_FILE} on ${branch} changed while it was being updated; retrying (attempt ${attempt + 1} of ${HISTORY_WRITE_ATTEMPTS}).`);
    }
  }
}

const HISTORY_WRITE_ATTEMPTS = 3;

function isWriteConflict(e: unknown): boolean {
  const status = typeof e === 'object' && e !== null ? (e as { status?: unknown }).status : undefined;
  return status === 409 || status === 422;
}

async function writeHistory(token: string, branch: string, snapshot: unknown): Promise<void> {
  const octokit = github.getOctokit(token);
  const { owner, repo } = github.context.repo;
  const message = `Add Budget Gate snapshot for ${github.context.sha.substring(0, 7)}`;

  let branchExists = true;
  try {
    await octokit.rest.repos.getBranch({ owner, repo, branch });
  } catch (e) {
    if (!isNotFound(e)) throw e;
    branchExists = false;
  }

  if (!branchExists) {
    const content = `${JSON.stringify({ snapshots: [snapshot] }, null, 2)}\n`;
    const tree = await octokit.rest.git.createTree({ owner, repo, tree: [{ path: HISTORY_FILE, mode: '100644', type: 'blob', content }] });
    const commit = await octokit.rest.git.createCommit({ owner, repo, message, tree: tree.data.sha, parents: [] });
    await octokit.rest.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha: commit.data.sha });
    core.info(`Created branch ${branch} with ${HISTORY_FILE} (1 snapshot).`);
    return;
  }

  let snapshots: unknown[] = [];
  let fileSha: string | undefined;
  try {
    const existing = await octokit.rest.repos.getContent({ owner, repo, path: HISTORY_FILE, ref: branch });
    if (Array.isArray(existing.data) || existing.data.type !== 'file' || !('content' in existing.data)) {
      throw new Error(`${HISTORY_FILE} on ${branch} is not a file`);
    }
    // For files over 1 MB the Contents API leaves `content` empty; the blob API returns files up
    // to 100 MB. 200 snapshots of a contract with about 20 functions reach 1 MB.
    let encoded = existing.data.content;
    if (!encoded && existing.data.size > 0) {
      const blob = await octokit.rest.git.getBlob({ owner, repo, file_sha: existing.data.sha });
      encoded = blob.data.content;
    }
    const parsed: unknown = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    const list = typeof parsed === 'object' && parsed !== null ? (parsed as { snapshots?: unknown }).snapshots : undefined;
    if (!Array.isArray(list)) {
      throw new Error(`${HISTORY_FILE} on ${branch} has no "snapshots" array; not overwriting it`);
    }
    snapshots = list;
    fileSha = existing.data.sha;
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }

  snapshots = [...snapshots, snapshot].slice(-HISTORY_LIMIT);
  const content = Buffer.from(`${JSON.stringify({ snapshots }, null, 2)}\n`).toString('base64');
  await octokit.rest.repos.createOrUpdateFileContents({ owner, repo, path: HISTORY_FILE, branch, message, content, sha: fileSha });
  core.info(`Added the snapshot to ${HISTORY_FILE} on ${branch} (${snapshots.length} snapshots).`);
}

// writeSummary adds text to the job summary. A failure to write it is a warning.
async function writeSummary(text: string): Promise<void> {
  try {
    await core.summary.addRaw(text).write();
  } catch (e) {
    core.warning(`Could not write the job summary: ${e}`);
  }
}

// isDefaultBranchPush is true for a push to the repository's default branch.
function isDefaultBranchPush(): boolean {
  const defaultBranch: string | undefined = github.context.payload.repository?.default_branch;
  if (defaultBranch) {
    return github.context.ref === `refs/heads/${defaultBranch}`;
  }
  return github.context.ref === 'refs/heads/main' || github.context.ref === 'refs/heads/master';
}

// parseExecute reads the execute input. Anything but true or false fails the run, so a typo cannot
// silently turn the check off.
export function parseExecute(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === '' || v === 'false') {
    return false;
  }
  if (v === 'true') {
    return true;
  }
  throw new Error(`execute must be true or false, not ${JSON.stringify(value)}`);
}

export async function run(): Promise<void> {
  try {
    const token = core.getInput('github-token');
    const baselinePath = core.getInput('baseline-path') || 'baseline.json';
    const newPath = core.getInput('new-path');
    const fixturePath = core.getInput('fixture-path');
    const rpcUrl = core.getInput('rpc-url');
    // Provider URLs often embed an API key, and the runner logs core's command line. Masking it
    // covers a URL that did not come straight from a secret (a variable, or one built from parts).
    if (rpcUrl) {
      core.setSecret(rpcUrl);
    }
    let binaryPath = core.getInput('binary-path');
    const binaryVersion = core.getInput('binary-version');
    const historyBranch = core.getInput('history-branch');
    const execute = parseExecute(core.getInput('execute'));
    if (execute && !fixturePath) {
      throw new Error('execute needs fixture-path: core only submits calls it measured from a fixture.');
    }

    // Download binary if version is specified
    const downloadCore = Boolean(binaryVersion && !binaryPath);
    if (downloadCore) {
      const asset = coreAsset(os.platform(), os.arch());
      core.info(`Downloading soroban-budget-core v${binaryVersion} (${asset})...`);
      const release = `${CORE_RELEASES}/v${binaryVersion}`;
      // SHA256SUMS lists every binary in the release, so an older release without this platform's
      // binary fails here with a clear message instead of a 404.
      const sums = fs.readFileSync(await tc.downloadTool(`${release}/SHA256SUMS`), 'utf8');
      if (!sums.split('\n').some((line) => line.trim().split(/\s+/)[1] === asset)) {
        throw new Error(`soroban-budget-core v${binaryVersion} has no ${asset}: releases up to v0.2.1 only include budget-core-linux-amd64. Use a newer binary-version, a Linux x64 runner, or binary-path.`);
      }
      const downloadPath = await tc.downloadTool(`${release}/${asset}`);
      verifyChecksum(downloadPath, sums, asset);
      core.info(`Checksum of ${asset} matches the release's SHA256SUMS.`);

      const binaryName = asset.endsWith('.exe') ? 'budget-core.exe' : 'budget-core';
      const cachedPath = await tc.cacheFile(downloadPath, binaryName, 'soroban-budget-core', binaryVersion);
      binaryPath = path.join(cachedPath, binaryName);

      if (os.platform() !== 'win32') {
        await exec.exec('chmod', ['+x', binaryPath]);
      }
    } else if (!binaryPath) {
      binaryPath = './budget-core';
    }

    if (!downloadCore) {
      await rejectPullRequestFile(binaryPath, 'The core binary', 'Use binary-version, or build core in an earlier step without committing it.');
    }
    if (!fixturePath) {
      await rejectPullRequestFile(newPath || 'new.json', 'The new snapshot', 'Write it in an earlier step without committing it, or use fixture-path.');
    }

    const baseline = await resolveBaseline(baselinePath, token);
    core.info(`Running Soroban Budget Guard Core against ${baseline.path}`);

    let output = '';
    let errorOutput = '';

    const options: exec.ExecOptions = {};
    options.listeners = {
      stdout: (data: Buffer) => {
        output += data.toString();
      },
      stderr: (data: Buffer) => {
        errorOutput += data.toString();
      }
    };

    options.ignoreReturnCode = true;

    // The snapshot core compares against the baseline; it becomes the next baseline on the default branch.
    let snapshotPath: string;
    const args = ['--baseline', baseline.path];
    if (fixturePath) {
      args.push('--fixture', fixturePath);
      if (rpcUrl) {
        args.push('--rpc-url', rpcUrl);
      }
      snapshotPath = 'new.json';
      // Recorded in the snapshot, so the history shows which commit each measurement is from.
      args.push('--output-json', snapshotPath, '--commit-sha', github.context.sha);
      // Core signs with the key in BUDGET_GATE_SECRET_KEY, which it inherits from this step's
      // environment; it is never put on the command line, which the runner logs.
      if (execute) {
        args.push('--execute');
      }
    } else {
      snapshotPath = newPath || 'new.json';
      args.push('--new', snapshotPath);
    }

    const exitCode = await exec.exec(binaryPath, args, options);

    // Core exits 0 when nothing regressed, 1 on a regression, and 2 when it could not compare
    // (bad input, RPC failure, ...). Only its exit code decides; the report text is not parsed.
    if (exitCode !== 0 && exitCode !== 1) {
      core.setOutput('regression_detected', 'false');
      const detail = errorOutput.trim() || 'no error output';
      core.setFailed(`soroban-budget-core failed with exit code ${exitCode}: ${detail}`);
      // The same note as the comment, never core's stderr: it can contain the RPC URL.
      await writeSummary(failedRunComment(exitCode));
      try {
        await upsertReportComment(token, failedRunComment(exitCode));
      } catch (e) {
        core.warning(`Could not update the PR comment: ${e}`);
      }
      return;
    }
    if (errorOutput.trim()) {
      core.info(errorOutput.trim());
    }

    const hasRegression = exitCode === 1;
    core.info(hasRegression ? 'Regression found. Generating PR comment...' : 'No regression. Generating PR comment...');

    // With execute, exit 1 can also mean a call failed on the network; the report says which.
    const failedBadge = execute ? 'Check%20Failed' : 'Regression%20Detected';
    const badgeUrl = hasRegression
      ? `https://img.shields.io/badge/BudgetGate-${failedBadge}-red`
      : 'https://img.shields.io/badge/BudgetGate-Passing-success';
    const note = baseline.note ? `${baseline.note}\n\n` : '';
    const report = `${COMMENT_MARKER}\n### 📊 Soroban Resource Budget Report\n\n![BudgetGate Status](${badgeUrl})\n\n${note}${output}\n\n*Generated by BudgetGate*`;

    // The job summary shows the report on every run, including where a comment cannot be posted.
    await writeSummary(report);

    // Post the markdown table to the PR
    if (github.context.payload.pull_request) {
      // A pull request from a fork gets a read-only token, so the comment fails there. That must
      // not fail the check: the result is decided by core's exit code below.
      try {
        await upsertReportComment(token, report);
      } catch (e) {
        core.warning(`Could not post the report as a PR comment (pull requests from forks get a read-only token); it is in the job summary. ${e}`);
      }
    } else {
      core.info('Not running in a Pull Request context. Skipping comment generation.');
      // Merged code is the new reference, so the snapshot is saved even after a regression.
      if (isDefaultBranchPush()) {
        await saveBaseline(snapshotPath);
        if (historyBranch) {
          try {
            await appendToHistory(token, historyBranch, snapshotPath);
          } catch (e) {
            core.warning(`Could not add the snapshot to ${HISTORY_FILE} on ${historyBranch}: ${e}`);
          }
        }
      }
    }

    core.setOutput('regression_detected', hasRegression.toString());

    if (hasRegression) {
      core.setFailed(execute
        ? 'Resource cost regression detected, or a call failed when executed. Check the report for details.'
        : 'Resource cost regression detected! Check the PR comment for details.');
    }

  } catch (error) {
    // Anything thrown must fail the step; a non-Error value would otherwise end the run green.
    core.setFailed(error instanceof Error ? error.message : String(error));
  }
}

if (require.main === module) {
  run();
}
