import * as cache from '@actions/cache';
import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as github from '@actions/github';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { HISTORY_FILE, readHistorySnapshots } from './history';
import { formatMessage } from './i18n';
import { checkSnapshotFile } from './snapshot';
import { fileAtCommit, trackedPath } from './committed-files';
import { firstRunFacts } from './first-run';

// The Actions cache matches entries by their file paths as well as their key, so the baseline is
// always saved and restored at this one path. It uses '/' on every OS (Node and core accept it on
// Windows) so a baseline saved on a Linux runner matches on Windows.
export const BASELINE_CACHE_PATH = '.budgetgate/baseline.json';
// Without this, @actions/cache marks entries made on Windows as Windows-only and Windows runners
// never restore entries saved elsewhere. It changes nothing on Linux and macOS.
const CROSS_OS_CACHE = true;
export const BASELINE_CACHE_PREFIX = 'budgetgate-baseline-';
// Upper bound for baseline-cache-keep, so one typo cannot ask for an unbounded list.
export const BASELINE_CACHE_KEEP_MAX = 1000;

// parseBaselineCacheKeep reads baseline-cache-keep (#204): empty turns cleanup off, otherwise a
// whole number from 1 to BASELINE_CACHE_KEEP_MAX. Anything else fails the run.
export function parseBaselineCacheKeep(value: string): number | undefined {
  const trimmed = (value || '').trim();
  if (trimmed === '') return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`baseline-cache-keep must be a whole number from 1 to ${BASELINE_CACHE_KEEP_MAX}, not ${JSON.stringify(value)}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > BASELINE_CACHE_KEEP_MAX) {
    throw new Error(`baseline-cache-keep must be a whole number from 1 to ${BASELINE_CACHE_KEEP_MAX}, not ${JSON.stringify(value)}`);
  }
  return parsed;
}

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

// Where the baseline came from (#113), set on every path through resolveBaseline and published as
// the baseline-source output:
// - file: the baseline-path file, as it is (not a pull request, or not committed);
// - base-commit: the committed baseline-path file, read from the pull request's base commit;
// - release: a snapshot attached to the baseline-release release;
// - cache: the snapshot cached for the base commit (or, for an event with no base commit, for the
//   commit being measured);
// - cache-other-commit: the newest cached snapshot of another commit;
// - history: a snapshot read from history-file on history-branch, after the cache had none (#61);
// - none: no baseline was found, so every function is new;
// - unusable: one was found but its schema_version is not one this Action reads, so every
//   function is new.
export type BaselineSource = 'file' | 'base-commit' | 'release' | 'cache' | 'cache-other-commit' | 'history' | 'none' | 'unusable';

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
  // True when core compares against an empty baseline (source none or unusable). Set only in
  // resolveBaseline, from source, so the two cannot disagree.
  empty?: boolean;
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
// HistorySource is the history-branch and history-file a baseline can be read from when the cache
// has none (#61); branch is empty when history-branch is not set.
export interface HistorySource {
  branch: string;
  file?: string;
}

export async function resolveBaseline(baselinePath: string, token: string, scope: string, releaseBaseline?: string, language?: string, history: HistorySource = { branch: '' }): Promise<Baseline> {
  const found = await usableBaseline(await findBaseline(baselinePath, token, scope, releaseBaseline, language, history));
  return { ...found, empty: !isRealBaseline(found.source) };
}

// usableBaseline replaces a baseline whose schema_version core does not read: it would fail the
// run with exit 2 and no report. Compared against an empty one instead, every function shows as
// new and the reason is noted. A file that is not JSON is still left for core to report.
function usableBaseline(found: Baseline): Baseline {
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

async function findBaseline(baselinePath: string, token: string, scope: string, releaseBaseline: string | undefined, language: string | undefined, history: HistorySource): Promise<Baseline> {
  if (releaseBaseline) {
    const fromRelease = await resolveReleaseBaseline(token, releaseBaseline);
    if (fromRelease) return fromRelease;
  }
  // A directory or other non-file at baseline-path is not a baseline (validateInputs warns).
  if (!fs.existsSync(baselinePath) || !fs.statSync(baselinePath).isFile()) {
    core.info(`Looking for a cached baseline, because ${baselinePath} is not a file.`);
    return resolveCachedBaseline(baselinePath, scope, token, history, language);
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
      note: formatMessage(language, 'baselineChangedNote', { baselinePath }),
    };
  }

  core.warning(`${baselinePath} is not in the base commit, so a baseline added by this pull request is not used.`);
  const cached = await resolveCachedBaseline(baselinePath, scope, token, history, language);
  const added = formatMessage(language, 'baselineAddedNote', { baselinePath });
  return { ...cached, note: cached.note ? `${added}\n\n${cached.note}` : added };
}

// resolveCachedBaseline restores the snapshot cached from the base branch, or writes an empty
// baseline with a visible note.
// resolveHistoryBaseline writes a snapshot from HISTORY_FILE on the history branch to the baseline
// path: the base commit's when the history has it, else the newest. It returns undefined, after a
// warning, when the history cannot be read, is empty, or the chosen snapshot is not a baseline.
async function resolveHistoryBaseline(token: string, branch: string, file: string, baseSha: string, cacheMiss: string): Promise<Baseline | undefined> {
  let snapshots: unknown[] | undefined;
  try {
    snapshots = await readHistorySnapshots(token, branch, file);
  } catch (e) {
    core.warning(`Could not read ${file} on ${branch} for a baseline: ${e}`);
    return undefined;
  }
  if (!snapshots || snapshots.length === 0) {
    core.warning(`${cacheMiss} ${file} on ${branch} has no snapshot to use instead.`);
    return undefined;
  }
  const exact = baseSha ? [...snapshots].reverse().find((s) => commitShaOf(s) === baseSha) : undefined;
  const chosen = exact ?? snapshots[snapshots.length - 1];
  const sha = commitShaOf(chosen);
  const commit = sha ? `commit ${sha.substring(0, 7)}` : 'a snapshot with no commit';
  const commitMd = sha ? `commit \`${sha.substring(0, 7)}\`` : 'a snapshot with no commit';
  if (!isBaseline(chosen)) {
    core.warning(`The snapshot of ${commit} in ${file} on ${branch} has no schema_version or functions, so it is not used as a baseline.`);
    return undefined;
  }
  fs.mkdirSync(path.dirname(BASELINE_CACHE_PATH), { recursive: true });
  // Written as read: the measurements are not changed.
  fs.writeFileSync(BASELINE_CACHE_PATH, `${JSON.stringify(chosen, null, 2)}\n`);
  const source = `\`${file}\` on \`${branch}\``;
  if (exact) {
    core.info(`${cacheMiss} Using the snapshot of ${commit} from ${file} on ${branch}.`);
    return { path: BASELINE_CACHE_PATH, source: 'history', commit: sha || undefined, note: `> **Baseline restored from ${source}, ${commitMd}:** nothing was cached for the base commit, so this compares against its snapshot in the history.` };
  }
  core.warning(`${cacheMiss} ${file} on ${branch} has no snapshot of ${baseSha ? `commit ${baseSha.substring(0, 7)}` : 'the base commit'}; comparing against its newest, ${commit}.`);
  return {
    path: BASELINE_CACHE_PATH,
    source: 'history',
    commit: sha || undefined,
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

async function resolveCachedBaseline(baselinePath: string, scope: string, token: string, history: HistorySource, language?: string): Promise<Baseline> {
  const pr = github.context.payload.pull_request;
  const mergeGroup = github.context.payload.merge_group;
  const eventBaseSha: string = (pr?.base?.sha ?? mergeGroupBaseSha(mergeGroup) ?? github.context.payload.before ?? '') as string;
  const hasEventBase = Boolean(eventBaseSha && !/^0+$/.test(eventBaseSha));

  let exactKey: string;
  let restoreKeys: string[] | undefined;
  let baseSha = eventBaseSha;
  // Every key of this measurement starts with prefix, so another fixture's baselines never match (#65).
  const prefix = baselineCachePrefix(scope);

  if (!hasEventBase) {
    const sha = github.context.sha || '';
    core.info(`Event has no base commit; looking up baseline for commit ${sha.substring(0, 7)}.`);
    exactKey = `${prefix}${sha}`;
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
    exactKey = `${prefix}${baseSha}`;
    restoreKeys = [prefix];
  }

  let cacheMiss = `No baseline file at ${baselinePath} and no cached baseline.`;
  let rejected = '';
  try {
    core.debug(`cache restore: key ${exactKey}${restoreKeys ? `, else the newest key starting with ${prefix}` : ''}, at ${BASELINE_CACHE_PATH}`);
    const key = await cache.restoreCache([BASELINE_CACHE_PATH], exactKey, restoreKeys, undefined, CROSS_OS_CACHE);
    core.debug(`cache restore result: ${key ?? 'no entry'}`);
    // A restored baseline gets the same check as one about to be saved (#199): entries saved
    // before that check, or written by another tool, can be broken.
    const check = key ? checkSnapshotFile(BASELINE_CACHE_PATH) : undefined;
    if (key && check && !check.ok) {
      cacheMiss = `The cached baseline ${key} is not used: ${check.reason}.`;
      rejected = `\n\n> The cached baseline \`${key}\` was not used: it is not a valid snapshot (${check.reason}).`;
    } else if (key) {
      core.info(`Restored baseline from cache entry ${key}.`);
      const keyCommit = key.substring(prefix.length);
      if (key === exactKey) {
        if (!hasEventBase) {
          const sha = github.context.sha || '';
          return {
            path: BASELINE_CACHE_PATH,
            source: 'cache',
            commit: keyCommit,
            note: `> **Baseline from this commit (\`${sha.substring(0, 7)}\`):** this event has no base commit, so it compares against the cached baseline of the commit being measured.`,
          };
        }
        return { path: BASELINE_CACHE_PATH, source: 'cache', commit: keyCommit };
      }
      // The prefix fallback picks the newest baseline of any commit, for example after GitHub
      // evicted the base commit's entry. Its deltas include every change since that commit.
      core.warning(`No baseline was cached for ${baseSha ? `commit ${baseSha.substring(0, 7)}` : 'this run'}; comparing against ${key} instead.`);
      return {
        path: BASELINE_CACHE_PATH,
        source: 'cache-other-commit',
        commit: keyCommit,
        note: formatMessage(language, 'baselineOtherCommitNote', {
          target: baseSha ? `the base commit (\`${baseSha.substring(0, 7)}\`)` : 'this run',
          cachedSha: key.substring(prefix.length, prefix.length + 7),
        }),
      };
    }
  } catch (e) {
    cacheMiss = `Could not restore the cached baseline: ${e}.`;
  }

  // The history branch keeps every default-branch snapshot, so it still has one after GitHub
  // evicted the cache entries (#61).
  if (history.branch) {
    const fromHistory = await resolveHistoryBaseline(token, history.branch, history.file || HISTORY_FILE, hasEventBase ? baseSha : '', cacheMiss);
    if (fromHistory) return fromHistory;
  }

  core.warning(`${cacheMiss} Every function will show as new${rejected ? '; the next default-branch run saves a new baseline' : ''}.`);

  fs.mkdirSync(path.dirname(BASELINE_CACHE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_CACHE_PATH, EMPTY_BASELINE);
  const sha = github.context.sha || '';
  const noBaselineDetail = hasEventBase
    ? `no \`${baselinePath}\` and nothing cached from the base branch`
    : `no \`${baselinePath}\` and nothing cached for commit \`${sha.substring(0, 7)}\` (this event has no base commit)`;
  return {
    source: 'none',
    path: BASELINE_CACHE_PATH,
    // An event without a base commit is described in English only, as is the reason a cached
    // baseline was rejected: it quotes the check's own message.
    note: (rejected
      ? `> **No usable baseline**: every function is shown as 🆕 NEW and the check passes. The next push to the default branch saves a new baseline.`
      : hasEventBase
      ? await firstRunNote(token, language)
      : `> **No baseline found** (${noBaselineDetail}), so every function is shown as 🆕 NEW. A baseline is saved when this workflow runs on the default branch.`) + rejected,
  };
}

// firstRunNote is the note of a pull request that found no baseline (#200): a welcome on a first
// run, or a lost cache when the default branch already ran this workflow successfully. It says
// that the check passes and what creates the baseline, and gives the lines to add when the
// workflow has no push trigger; a fact it cannot find out is left out.
async function firstRunNote(token: string, language: string | undefined): Promise<string> {
  const branch: string = github.context.payload.repository?.default_branch || 'main';
  const facts = await firstRunFacts(token, branch);
  if (facts.earlierRun) return formatMessage(language, 'baselineLostNote', { branch });
  return (
    formatMessage(language, 'baselineFirstRunNote', { branch }) +
    (facts.pushTrigger === false ? formatMessage(language, 'baselineNoPushNote', { branch }) : '') +
    (facts.earlierRun === undefined ? formatMessage(language, 'baselineUnknownCacheNote', { branch }) : '')
  );
}

// saveBaseline caches the snapshot that was just compared as the baseline for this commit. It
// returns the key saved, or undefined when the save failed.
export async function saveBaseline(snapshotPath: string, scope: string): Promise<string | undefined> {
  try {
    if (path.resolve(snapshotPath) !== path.resolve(BASELINE_CACHE_PATH)) {
      fs.mkdirSync(path.dirname(BASELINE_CACHE_PATH), { recursive: true });
      fs.copyFileSync(snapshotPath, BASELINE_CACHE_PATH);
    }
    const key = `${baselineCachePrefix(scope)}${github.context.sha}`;
    const cacheId = await cache.saveCache([BASELINE_CACHE_PATH], key, undefined, CROSS_OS_CACHE);
    core.info(`Saved baseline to cache entry ${key} (id ${cacheId}).`);
    return key;
  } catch (e) {
    core.warning(`Failed to save baseline cache: ${e}`);
    return undefined;
  }
}

// cleanupBaselineCache keeps the newest `keep` cache entries of this measurement and deletes the
// older ones after a successful save (#204). Only keys that start with this measurement's prefix
// are deleted, so another measurement's baselines and the build cache are never touched. A missing
// actions: write permission throws, and the caller reports it as a warning.
export async function cleanupBaselineCache(token: string, scope: string, keep: number): Promise<number> {
  const octokit = github.getOctokit(token);
  const { owner, repo } = github.context.repo;
  const prefix = baselineCachePrefix(scope);
  type Entry = { id: number; key: string; last_accessed_at?: string; created_at?: string };
  const entries: Entry[] = [];
  for (let page = 1; page <= 100; page++) {
    const res = await octokit.rest.actions.getActionsCacheList({ owner, repo, key: prefix, per_page: 100, page });
    const list = (res.data?.actions_caches ?? []) as Array<{ id?: unknown; key?: unknown; last_accessed_at?: string; created_at?: string }>;
    for (const item of list) {
      if (typeof item.id === 'number' && typeof item.key === 'string' && item.key.startsWith(prefix)) {
        entries.push({ id: item.id, key: item.key, last_accessed_at: item.last_accessed_at, created_at: item.created_at });
      }
    }
    if (list.length < 100) break;
  }
  const newestFirst = entries.sort((a, b) => {
    const ta = Date.parse(a.last_accessed_at || a.created_at || '') || 0;
    const tb = Date.parse(b.last_accessed_at || b.created_at || '') || 0;
    return tb !== ta ? tb - ta : b.id - a.id;
  });
  const old = newestFirst.slice(keep);
  for (const entry of old) {
    await octokit.rest.actions.deleteActionsCacheById({ owner, repo, cache_id: entry.id });
  }
  core.info(`Deleted ${old.length} old baseline cache ${old.length === 1 ? 'entry' : 'entries'}; kept the newest ${Math.min(keep, newestFirst.length)} for this measurement.`);
  return old.length;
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
