import * as cache from '@actions/cache';
import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as github from '@actions/github';
import * as fs from 'fs';
import * as path from 'path';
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

// Where the baseline came from (#113), set on every path through resolveBaseline and published as
// the baseline-source output:
// - file: the baseline-path file, as it is (not a pull request, or not committed);
// - base-commit: the committed baseline-path file, read from the pull request's base commit;
// - release: a snapshot attached to the baseline-release release;
// - cache: the snapshot cached for the base commit;
// - cache-other-commit: the newest cached snapshot of another commit;
// - none: no baseline was found, so every function is new;
// - unusable: one was found but its schema_version is not one this Action reads, so every
//   function is new.
export type BaselineSource = 'file' | 'base-commit' | 'release' | 'cache' | 'cache-other-commit' | 'none' | 'unusable';

// Sources that compare against a real measurement; the others show every function as new.
export function isRealBaseline(source: BaselineSource): boolean {
  return source !== 'none' && source !== 'unusable';
}

export interface Baseline {
  path: string;
  source: BaselineSource;
  // The commit the baseline was measured at when the source knows it (the cache key's commit);
  // otherwise the snapshot's own commit_sha is used.
  commit?: string;
  // Shown at the top of the PR comment when the baseline is not a real one.
  note?: string;
}

// The snapshot versions core reads (its SCHEMA.md).
const SUPPORTED_SCHEMA_VERSIONS = ['1.0', '2.0'];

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
export async function resolveBaseline(baselinePath: string, token: string, releaseBaseline?: string): Promise<Baseline> {
  const found = await findBaseline(baselinePath, token, releaseBaseline);
  // A baseline whose version core does not read would fail the run with exit 2 and no report;
  // compared against an empty one instead, every function shows as new and the reason is noted.
  // A file that is not JSON is still left for core to report.
  let version: unknown;
  try {
    version = (JSON.parse(fs.readFileSync(found.path, 'utf8')) as { schema_version?: unknown }).schema_version;
  } catch {
    return found;
  }
  if (typeof version === 'string' && SUPPORTED_SCHEMA_VERSIONS.includes(version)) {
    return found;
  }
  const reason = `its schema_version is ${JSON.stringify(version ?? null)}; this Action reads ${SUPPORTED_SCHEMA_VERSIONS.join(' and ')}`;
  core.warning(`The baseline from ${found.source} (${found.path}) cannot be used: ${reason}. Every function will show as new.`);
  fs.mkdirSync(path.dirname(BASELINE_CACHE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_CACHE_PATH, EMPTY_BASELINE);
  return {
    path: BASELINE_CACHE_PATH,
    source: 'unusable',
    note: `> **The baseline could not be used** (\`${found.path}\`: ${reason}), so every function is shown as 🆕 NEW.`,
  };
}

async function findBaseline(baselinePath: string, token: string, releaseBaseline?: string): Promise<Baseline> {
  if (releaseBaseline) {
    const fromRelease = await resolveReleaseBaseline(token, releaseBaseline);
    if (fromRelease) return fromRelease;
  }
  if (!fs.existsSync(baselinePath)) {
    core.info(`Looking for a cached baseline, because ${baselinePath} does not exist.`);
    return resolveCachedBaseline(baselinePath);
  }
  const pr = github.context.payload.pull_request;
  const mergeGroup = github.context.payload.merge_group;
  const hasPrContext = Boolean(pr || mergeGroup);
  const tracked = hasPrContext ? await trackedPath(baselinePath) : undefined;
  if (!hasPrContext || !tracked) {
    core.info(`Using baseline file ${baselinePath}.`);
    return { path: baselinePath, source: 'file' };
  }

  const baseSha: string = (pr?.base?.sha ?? mergeGroupBaseSha(mergeGroup)) as string;
  const baseCopy = baseSha ? await fileAtCommit(token, tracked, baseSha) : undefined;
  if (baseCopy !== undefined) {
    fs.mkdirSync(path.dirname(BASE_BASELINE_PATH), { recursive: true });
    fs.writeFileSync(BASE_BASELINE_PATH, baseCopy);
    core.info(`Using ${baselinePath} from the base commit ${baseSha.substring(0, 7)}.`);
    if (baseCopy === fs.readFileSync(baselinePath, 'utf8')) {
      return { path: BASE_BASELINE_PATH, source: 'base-commit' };
    }
    return {
      path: BASE_BASELINE_PATH,
      source: 'base-commit',
      note: `> **This pull request changes \`${baselinePath}\`.** It is compared against the base branch's copy; the new baseline applies once it is merged.`,
    };
  }

  core.warning(`${baselinePath} is not in the base commit, so a baseline added by this pull request is not used.`);
  const cached = await resolveCachedBaseline(baselinePath);
  const added = `> **This pull request adds \`${baselinePath}\`.** A baseline added by a pull request is not used until it is merged.`;
  return { ...cached, note: cached.note ? `${added}\n\n${cached.note}` : added };
}

// resolveCachedBaseline restores the snapshot cached from the base branch, or writes an empty
// baseline with a visible note.
async function resolveCachedBaseline(baselinePath: string): Promise<Baseline> {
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
  const exactKey = `${BASELINE_CACHE_PREFIX}${baseSha}`;
  core.debug(`cache restore: key ${exactKey}, else the newest key starting with ${BASELINE_CACHE_PREFIX}, at ${BASELINE_CACHE_PATH}`);
  try {
    const key = await cache.restoreCache([BASELINE_CACHE_PATH], exactKey, [BASELINE_CACHE_PREFIX], undefined, CROSS_OS_CACHE);
    core.debug(`cache restore result: ${key ?? 'no entry'}`);
    if (key) {
      core.info(`Restored baseline from cache entry ${key}.`);
      const keyCommit = key.substring(BASELINE_CACHE_PREFIX.length);
      if (key === exactKey) {
        return { path: BASELINE_CACHE_PATH, source: 'cache', commit: keyCommit };
      }
      // The prefix fallback picks the newest baseline of any commit, for example after GitHub
      // evicted the base commit's entry. Its deltas include every change since that commit.
      core.warning(`No baseline was cached for ${baseSha ? `commit ${baseSha.substring(0, 7)}` : 'this run'}; comparing against ${key} instead.`);
      return {
        path: BASELINE_CACHE_PATH,
        source: 'cache-other-commit',
        commit: keyCommit,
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
    source: 'none',
    note: `> **No baseline found** (no \`${baselinePath}\` and nothing cached from the base branch), so every function is shown as 🆕 NEW. A baseline is saved when this workflow runs on the default branch.`,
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
    return { path: outPath, source: 'release', note: `> **Baseline from release ${release.data.tag_name}.**` };
  } catch (e) {
    core.warning(`Could not use the release baseline (${selector}): ${e}. Falling back to the normal baseline.`);
    return undefined;
  }
}
