import * as cache from '@actions/cache';
import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as github from '@actions/github';
import * as fs from 'fs';
import * as path from 'path';
import { formatMessage } from './i18n';
import { checkSnapshotFile } from './snapshot';
import { fileAtCommit, trackedPath } from './committed-files';

// The Actions cache matches entries by their file paths as well as their key, so the baseline is
// always saved and restored at this one path. It uses '/' on every OS (Node and core accept it on
// Windows) so a baseline saved on a Linux runner matches on Windows.
export const BASELINE_CACHE_PATH = '.budgetgate/baseline.json';
// Without this, @actions/cache marks entries made on Windows as Windows-only and Windows runners
// never restore entries saved elsewhere. It changes nothing on Linux and macOS.
const CROSS_OS_CACHE = true;
export const BASELINE_CACHE_PREFIX = 'budgetgate-baseline-';

// A baseline with no functions: core then reports every function as new.
const EMPTY_BASELINE = '{"schema_version":"2.0","functions":[]}\n';

interface Baseline {
  path: string;
  // Shown at the top of the PR comment when the baseline is not a real one.
  note?: string;
  // True when no baseline was found and core compares against an empty one.
  empty?: boolean;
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
export async function resolveBaseline(baselinePath: string, token: string, releaseBaseline?: string, language?: string): Promise<Baseline> {
  if (releaseBaseline) {
    const fromRelease = await resolveReleaseBaseline(token, releaseBaseline);
    if (fromRelease) return fromRelease;
  }
  // A directory or other non-file at baseline-path is not a baseline (validateInputs warns).
  if (!fs.existsSync(baselinePath) || !fs.statSync(baselinePath).isFile()) {
    return resolveCachedBaseline(baselinePath, language);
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
      note: formatMessage(language, 'baselineChangedNote', { baselinePath }),
    };
  }

  core.warning(`${baselinePath} is not in the base commit, so a baseline added by this pull request is not used.`);
  const cached = await resolveCachedBaseline(baselinePath, language);
  const added = formatMessage(language, 'baselineAddedNote', { baselinePath });
  return { path: cached.path, empty: cached.empty, note: cached.note ? `${added}\n\n${cached.note}` : added };
}

// resolveCachedBaseline restores the snapshot cached from the base branch, or writes an empty
// baseline with a visible note.
async function resolveCachedBaseline(baselinePath: string, language?: string): Promise<Baseline> {
  const pr = github.context.payload.pull_request;
  const mergeGroup = github.context.payload.merge_group;
  const eventBaseSha: string = (pr?.base?.sha ?? mergeGroupBaseSha(mergeGroup) ?? github.context.payload.before ?? '') as string;
  const hasEventBase = Boolean(eventBaseSha && !/^0+$/.test(eventBaseSha));

  let exactKey: string;
  let restoreKeys: string[] | undefined;
  let baseSha = eventBaseSha;

  if (!hasEventBase) {
    const sha = github.context.sha || '';
    core.info(`Event has no base commit; looking up baseline for commit ${sha.substring(0, 7)}.`);
    exactKey = `${BASELINE_CACHE_PREFIX}${sha}`;
    restoreKeys = undefined;
  } else {
    // When the run checks out a merge commit, its second parent is the base commit that was actually
    // compared. Prefer it when it is available, so a base branch that moved after the event does not
    // skew the report. Without that history, keep the event's base commit.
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
    exactKey = `${BASELINE_CACHE_PREFIX}${baseSha}`;
    restoreKeys = [BASELINE_CACHE_PREFIX];
  }

  let rejected = '';
  try {
    const key = await cache.restoreCache([BASELINE_CACHE_PATH], exactKey, restoreKeys, undefined, CROSS_OS_CACHE);
    // A restored baseline gets the same check as one about to be saved (#199): entries saved
    // before that check, or written by another tool, can be broken.
    const check = key ? checkSnapshotFile(BASELINE_CACHE_PATH) : undefined;
    if (key && check && !check.ok) {
      core.warning(`The cached baseline ${key} is not used: ${check.reason}. Every function will show as new; the next default-branch run saves a new baseline.`);
      rejected = `\n\n> The cached baseline \`${key}\` was not used: it is not a valid snapshot (${check.reason}).`;
    } else if (key) {
      core.info(`Restored baseline from cache entry ${key}.`);
      if (key === exactKey) {
        if (!hasEventBase) {
          const sha = github.context.sha || '';
          return {
            path: BASELINE_CACHE_PATH,
            note: `> **Baseline from this commit (\`${sha.substring(0, 7)}\`):** this event has no base commit, so it compares against the cached baseline of the commit being measured.`,
          };
        }
        return { path: BASELINE_CACHE_PATH };
      }
      // The prefix fallback picks the newest baseline of any commit, for example after GitHub
      // evicted the base commit's entry. Its deltas include every change since that commit.
      core.warning(`No baseline was cached for ${baseSha ? `commit ${baseSha.substring(0, 7)}` : 'this run'}; comparing against ${key} instead.`);
      return {
        path: BASELINE_CACHE_PATH,
        note: formatMessage(language, 'baselineOtherCommitNote', {
          target: baseSha ? `the base commit (\`${baseSha.substring(0, 7)}\`)` : 'this run',
          cachedSha: key.substring(BASELINE_CACHE_PREFIX.length, BASELINE_CACHE_PREFIX.length + 7),
        }),
      };
    } else {
      core.warning(`No baseline file at ${baselinePath} and no cached baseline. Every function will show as new.`);
    }
  } catch (e) {
    core.warning(`Could not restore the cached baseline: ${e}. Every function will show as new.`);
  }

  fs.mkdirSync(path.dirname(BASELINE_CACHE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_CACHE_PATH, EMPTY_BASELINE);
  const sha = github.context.sha || '';
  const noBaselineDetail = hasEventBase
    ? `no \`${baselinePath}\` and nothing cached from the base branch`
    : `no \`${baselinePath}\` and nothing cached for commit \`${sha.substring(0, 7)}\` (this event has no base commit)`;
  return {
    empty: true,
    path: BASELINE_CACHE_PATH,
    // An event without a base commit is described in English only, as is the reason a cached
    // baseline was rejected: it quotes the check's own message.
    note: (hasEventBase
      ? formatMessage(language, 'baselineNoBaselineNote', { baselinePath })
      : `> **No baseline found** (${noBaselineDetail}), so every function is shown as 🆕 NEW. A baseline is saved when this workflow runs on the default branch.`) + rejected,
  };
}

// saveBaseline caches the snapshot that was just compared as the baseline for this commit.
export async function saveBaseline(snapshotPath: string): Promise<void> {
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
