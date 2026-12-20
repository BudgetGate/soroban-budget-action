import * as cache from '@actions/cache';
import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as github from '@actions/github';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { HISTORY_FILE, readHistorySnapshots } from './history';
import { fileAtCommit, trackedPath } from './committed-files';

// The Actions cache matches entries by their file paths as well as their key, so the baseline is
// always saved and restored at this one path. It uses '/' on every OS (Node and core accept it on
// Windows) so a baseline saved on a Linux runner matches on Windows.
export const BASELINE_CACHE_PATH = '.budgetgate/baseline.json';
// Without this, @actions/cache marks entries made on Windows as Windows-only and Windows runners
// never restore entries saved elsewhere. It changes nothing on Linux and macOS.
const CROSS_OS_CACHE = true;
export const BASELINE_CACHE_PREFIX = 'budgetgate-baseline-';

// measurementScope names one measurement (#65): its fixture-path, else the snapshot it compares
// (new-path, default new.json). Two Budget Gate steps in one workflow measure different files, so
// they get separate cache entries and snapshot paths. The core version is not part of it: a
// different binary-version measures the same thing. The path is normalised so that
// "./budget/fixture.json" and "budget/fixture.json" are the same measurement.
export function measurementScope(fixturePath: string, newPath: string): string {
  const id = path.posix.normalize((fixturePath || newPath || 'new.json').replace(/\\/g, '/')).replace(/^\.\//, '');
  return crypto.createHash('sha256').update(id).digest('hex').substring(0, 12);
}

// baselineCachePrefix is the start of every cache key of one measurement. It ends in "-", so it
// never matches another measurement's keys, or the unscoped keys saved before #65.
export function baselineCachePrefix(scope: string): string {
  return `${BASELINE_CACHE_PREFIX}${scope}-`;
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

// mergeGroupBaseSha reads the base commit from a merge_group payload. GitHub sends base_sha in
// the webhook; some documented examples use base_commit.sha or base_commit.id.
function mergeGroupBaseSha(mergeGroup: any): string | undefined {
  return mergeGroup?.base_sha ?? mergeGroup?.base_commit?.sha ?? mergeGroup?.base_commit?.id;
}

// resolveBaseline picks the baseline to compare against: a file at baseline-path if it exists,
// else the snapshot cached from the base branch, else an empty baseline with a visible note.
// On a pull request a committed baseline file is read from the base commit, since the pull
// request could edit it; a file written by an earlier step (not committed) is used as it is.
export async function resolveBaseline(baselinePath: string, token: string, scope: string, releaseBaseline?: string, historyBranch = ''): Promise<Baseline> {
  if (releaseBaseline) {
    const fromRelease = await resolveReleaseBaseline(token, releaseBaseline);
    if (fromRelease) return fromRelease;
  }
  if (!fs.existsSync(baselinePath)) {
    return resolveCachedBaseline(baselinePath, scope, token, historyBranch);
  }
  const pr = github.context.payload.pull_request;
  const mergeGroup = github.context.payload.merge_group;
  const hasPrContext = Boolean(pr || mergeGroup);
  const tracked = hasPrContext ? await trackedPath(baselinePath) : undefined;
  if (!hasPrContext || !tracked) {
    core.info(`Using baseline file ${baselinePath}.`);
    return { path: baselinePath };
  }

  const baseSha: string = (pr?.base?.sha ?? mergeGroupBaseSha(mergeGroup)) as string;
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
  const cached = await resolveCachedBaseline(baselinePath, scope, token, historyBranch);
  const added = `> **This pull request adds \`${baselinePath}\`.** A baseline added by a pull request is not used until it is merged.`;
  return { path: cached.path, note: cached.note ? `${added}\n\n${cached.note}` : added };
}

// resolveCachedBaseline restores the snapshot cached from the base branch, or writes an empty
// baseline with a visible note.
// resolveHistoryBaseline writes a snapshot from HISTORY_FILE on the history branch to the baseline
// path: the base commit's when the history has it, else the newest. It returns undefined, after a
// warning, when the history cannot be read, is empty, or the chosen snapshot is not a baseline.
async function resolveHistoryBaseline(token: string, branch: string, baseSha: string, cacheMiss: string): Promise<Baseline | undefined> {
  let snapshots: unknown[] | undefined;
  try {
    snapshots = await readHistorySnapshots(token, branch);
  } catch (e) {
    core.warning(`Could not read ${HISTORY_FILE} on ${branch} for a baseline: ${e}`);
    return undefined;
  }
  if (!snapshots || snapshots.length === 0) {
    core.warning(`${cacheMiss} ${HISTORY_FILE} on ${branch} has no snapshot to use instead.`);
    return undefined;
  }
  const exact = baseSha ? [...snapshots].reverse().find((s) => commitShaOf(s) === baseSha) : undefined;
  const chosen = exact ?? snapshots[snapshots.length - 1];
  const sha = commitShaOf(chosen);
  const commit = sha ? `commit ${sha.substring(0, 7)}` : 'a snapshot with no commit';
  const commitMd = sha ? `commit \`${sha.substring(0, 7)}\`` : 'a snapshot with no commit';
  if (!isBaseline(chosen)) {
    core.warning(`The snapshot of ${commit} in ${HISTORY_FILE} on ${branch} has no schema_version or functions, so it is not used as a baseline.`);
    return undefined;
  }
  fs.mkdirSync(path.dirname(BASELINE_CACHE_PATH), { recursive: true });
  // Written as read: the measurements are not changed.
  fs.writeFileSync(BASELINE_CACHE_PATH, `${JSON.stringify(chosen, null, 2)}\n`);
  const source = `\`${HISTORY_FILE}\` on \`${branch}\``;
  if (exact) {
    core.info(`${cacheMiss} Using the snapshot of ${commit} from ${HISTORY_FILE} on ${branch}.`);
    return { path: BASELINE_CACHE_PATH, note: `> **Baseline restored from ${source}, ${commitMd}:** nothing was cached for the base commit, so this compares against its snapshot in the history.` };
  }
  core.warning(`${cacheMiss} ${HISTORY_FILE} on ${branch} has no snapshot of ${baseSha ? `commit ${baseSha.substring(0, 7)}` : 'the base commit'}; comparing against its newest, ${commit}.`);
  return {
    path: BASELINE_CACHE_PATH,
    note: `> **Baseline restored from ${source}, ${commitMd}, which is not the base commit${baseSha ? ` (\`${baseSha.substring(0, 7)}\`)` : ''}:** nothing was cached and the history has no snapshot of the base commit, so this compares against its newest snapshot. Changes made between the two commits show up in the deltas too.`,
  };
}

function commitShaOf(snapshot: unknown): string {
  const sha = typeof snapshot === 'object' && snapshot !== null ? (snapshot as { commit_sha?: unknown }).commit_sha : undefined;
  return typeof sha === 'string' ? sha : '';
}

// isBaseline is what core needs from a baseline: a schema_version and a functions array.
function isBaseline(snapshot: unknown): boolean {
  if (typeof snapshot !== 'object' || snapshot === null) return false;
  const { schema_version: version, functions } = snapshot as { schema_version?: unknown; functions?: unknown };
  return typeof version === 'string' && version !== '' && Array.isArray(functions);
}

async function resolveCachedBaseline(baselinePath: string, scope: string, token: string, historyBranch: string): Promise<Baseline> {
  const pr = github.context.payload.pull_request;
  const mergeGroup = github.context.payload.merge_group;
  const eventBaseSha: string = (pr?.base?.sha ?? mergeGroupBaseSha(mergeGroup) ?? github.context.payload.before ?? '') as string;
  // When the run checks out a merge commit, its second parent is the base commit that was actually
  // compared. Prefer it when it is available, so a base branch that moved after the event does not
  // skew the report. Without that history, keep the event's base commit.
  let baseSha = eventBaseSha;
  try {
    const out = await exec.getExecOutput('git', ['rev-parse', 'HEAD^1'], { ignoreReturnCode: true, silent: true });
    const mergeBase = (out.stdout || '').trim();
    if (out.exitCode === 0 && mergeBase) {
      if (mergeBase !== eventBaseSha && eventBaseSha) {
        core.info(`Base commit from the checked-out merge commit (${mergeBase.substring(0, 7)}) differs from the one in the event (${eventBaseSha.substring(0, 7)}); using the checked-out one.`);
      }
      baseSha = mergeBase;
    }
  } catch (e) {
    core.info(`Could not read the base commit from the checked-out merge commit: ${e}`);
  }
  const prefix = baselineCachePrefix(scope);
  const exactKey = `${prefix}${baseSha}`;
  let cacheMiss = `No baseline file at ${baselinePath} and no cached baseline.`;
  try {
    const key = await cache.restoreCache([BASELINE_CACHE_PATH], exactKey, [prefix], undefined, CROSS_OS_CACHE);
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
        note: `> **Baseline from another commit:** nothing was cached for ${baseSha ? `the base commit (\`${baseSha.substring(0, 7)}\`)` : 'this run'}, so this compares against the newest cached baseline (\`${key.substring(prefix.length, prefix.length + 7)}\`). Changes made between the two commits show up in the deltas too.`,
      };
    }
  } catch (e) {
    cacheMiss = `Could not restore the cached baseline: ${e}.`;
  }

  // The history branch keeps every default-branch snapshot, so it still has one after GitHub
  // evicted the cache entries (#61).
  if (historyBranch) {
    const fromHistory = await resolveHistoryBaseline(token, historyBranch, baseSha, cacheMiss);
    if (fromHistory) return fromHistory;
  }

  core.warning(`${cacheMiss} Every function will show as new.`);

  fs.mkdirSync(path.dirname(BASELINE_CACHE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_CACHE_PATH, EMPTY_BASELINE);
  return {
    path: BASELINE_CACHE_PATH,
    note: `> **No baseline found** (no \`${baselinePath}\` and nothing cached from the base branch), so every function is shown as 🆕 NEW. A baseline is saved when this workflow runs on the default branch.`,
  };
}

// saveBaseline caches the snapshot that was just compared as the baseline for this commit.
export async function saveBaseline(snapshotPath: string, scope: string): Promise<void> {
  try {
    if (path.resolve(snapshotPath) !== path.resolve(BASELINE_CACHE_PATH)) {
      fs.mkdirSync(path.dirname(BASELINE_CACHE_PATH), { recursive: true });
      fs.copyFileSync(snapshotPath, BASELINE_CACHE_PATH);
    }
    const key = `${baselineCachePrefix(scope)}${github.context.sha}`;
    const cacheId = await cache.saveCache([BASELINE_CACHE_PATH], key, undefined, CROSS_OS_CACHE);
    core.info(`Saved baseline to cache entry ${key} (id ${cacheId}).`);
  } catch (e) {
    core.warning(`Failed to save baseline cache: ${e}`);
  }
}

// resolveReleaseBaseline downloads a snapshot attached to a release and uses it as the baseline.
async function resolveReleaseBaseline(token: string, selector: string): Promise<Baseline | undefined> {
  try {
    const octokit = github.getOctokit(token);
    const { owner, repo } = github.context.repo;
    const release = selector === 'latest'
      ? await octokit.rest.repos.getLatestRelease({ owner, repo })
      : await octokit.rest.repos.getReleaseByTag({ owner, repo, tag: selector });
    const asset = (release.data.assets || []).find((a: any) => /\.json$/i.test(a.name) && /baseline|snapshot/i.test(a.name));
    if (!asset) {
      core.warning(`Release ${release.data.tag_name} has no baseline snapshot asset; falling back to the normal baseline.`);
      return undefined;
    }
    if (asset.size && asset.size > 1_000_000) {
      core.warning(`Release baseline asset is too large (${asset.size} bytes); falling back to the normal baseline.`);
      return undefined;
    }
    const assetResponse = await octokit.rest.repos.getReleaseAsset({
      owner,
      repo,
      asset_id: asset.id,
      headers: { accept: 'application/octet-stream' },
    });
    const buf = Buffer.isBuffer(assetResponse.data)
      ? assetResponse.data
      : Buffer.from(assetResponse.data as any);
    if (buf.byteLength > 1_000_000) {
      core.warning('Release baseline asset exceeds the size limit; falling back to the normal baseline.');
      return undefined;
    }
    // Treat the downloaded file as data only: parse it before using it.
    JSON.parse(buf.toString('utf8'));
    const outPath = '.budgetgate/release-baseline.json';
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buf);
    core.info(`Using the baseline from release ${release.data.tag_name}.`);
    return { path: outPath, note: `> **Baseline from release ${release.data.tag_name}.**` };
  } catch (e) {
    core.warning(`Could not use the release baseline (${selector}): ${e}. Falling back to the normal baseline.`);
    return undefined;
  }
}
