import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import { isNotFound } from './errors';
import { renderTrendSvg } from './trend';

export const BADGE_FILE = 'badge.json';
export const TREND_FILE = 'trend.svg';

// The history file the dashboard reads: {"snapshots": [...]} with the oldest snapshot first.
export const HISTORY_FILE = 'history.json';
// Older snapshots are dropped so the file stays small enough to fetch from a browser.
export const HISTORY_LIMIT = 200;
export const HISTORY_MAX_LIMIT = 2000;

export function parseHistoryLimit(value: string): number {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === 'default') {
    return HISTORY_LIMIT;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`history-limit must be a whole number from 1 to ${HISTORY_MAX_LIMIT}, not ${JSON.stringify(value)}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > HISTORY_MAX_LIMIT) {
    throw new Error(`history-limit must be a whole number from 1 to ${HISTORY_MAX_LIMIT}, not ${JSON.stringify(value)}`);
  }
  return parsed;
}

// validateHistoryFile ensures the path stays inside the history branch root and is safe on Windows and in URLs.
export function validateHistoryFile(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return HISTORY_FILE;
  if (trimmed.startsWith('/')) {
    throw new Error(`Invalid history-file "${raw}": path must be relative to the branch root (remove leading "/").`);
  }
  if (trimmed.includes('\\')) {
    throw new Error(`Invalid history-file "${raw}": use "/" instead of "\\" for subfolders.`);
  }
  if (/[<>:"|?*]/.test(trimmed) || [...trimmed].some((ch) => ch.charCodeAt(0) < 32)) {
    throw new Error(`Invalid history-file "${raw}": contains characters not allowed on Windows (< > : " | ? * or control characters).`);
  }
  if (/[\s#%]/.test(trimmed)) {
    throw new Error(`Invalid history-file "${raw}": must not contain whitespace, "#", or "%" so it works cleanly in URLs.`);
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Invalid history-file "${raw}": path must not contain empty, ".", or ".." segments.`);
    }
  }
  return trimmed;
}

// appendToHistory adds the snapshot to historyFile on the history branch. A missing branch is
// created with no parent commit, so it shares no history with the code branches.
export interface HistoryWriteOptions {
  badge?: boolean;
  trend?: boolean;
  hasRegression?: boolean;
  execute?: boolean;
  historyFile?: string;
  limit?: number;
}

export async function appendToHistory(token: string, branch: string, snapshotPath: string, options: HistoryWriteOptions | string | number = {}): Promise<void> {
  const opts: HistoryWriteOptions = typeof options === 'string' ? { historyFile: options } : typeof options === 'number' ? { limit: options } : options;
  const targetFile = validateHistoryFile(opts.historyFile || HISTORY_FILE);
  const snapshot: unknown = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  // Two default-branch runs can write at once. The loser's write is rejected (409 for a stale
  // file sha, 422 for a branch that now exists), so it reads the history again and retries.
  for (let attempt = 1; ; attempt++) {
    try {
      await writeHistory(token, branch, snapshot, { ...opts, historyFile: targetFile });
      return;
    } catch (e) {
      if (!isWriteConflict(e) || attempt >= HISTORY_WRITE_ATTEMPTS) throw e;
      core.info(`${targetFile} on ${branch} changed while it was being updated; retrying (attempt ${attempt + 1} of ${HISTORY_WRITE_ATTEMPTS}).`);
    }
  }
}

const HISTORY_WRITE_ATTEMPTS = 3;

function badgeJson(hasRegression: boolean, execute: boolean): { schemaVersion: number; label: string; message: string; color: string } {
  const failed = hasRegression;
  const message = failed ? (execute ? 'check failed' : 'regression') : 'passing';
  const color = failed ? 'red' : 'brightgreen';
  return { schemaVersion: 1, label: 'budget gate', message, color };
}

function isWriteConflict(e: unknown): boolean {
  const status = typeof e === 'object' && e !== null ? (e as { status?: unknown }).status : undefined;
  return status === 409 || status === 422;
}

// serializeHistory writes the history as compact JSON with one snapshot per line (#193):
//
//   {"snapshots":[
//   {...},
//   {...}
//   ]}
//
// Indentation roughly doubled the file, which every dashboard visit downloads, while one line per
// snapshot keeps a Git diff of the branch readable: a write adds a line (and drops the first once
// HISTORY_LIMIT is reached). It is the same JSON value, so readers need no change.
export function serializeHistory(snapshots: unknown[]): string {
  return `{"snapshots":[\n${snapshots.map((s) => JSON.stringify(s)).join(',\n')}\n]}\n`;
}

// checkedHistory parses an existing history file and checks it before it is extended (#199). A
// damaged file throws, so it is never overwritten, with what to change to repair it. Each entry
// only needs the shape of a snapshot (an object with schema_version and a functions array): the
// history keeps what earlier runs recorded, including entries older checks let through.
export function checkedHistory(text: string, branch: string, file: string = HISTORY_FILE): unknown[] {
  const repair = `Repair it in a commit on ${branch} (it must stay {"snapshots": [...]}, oldest first), or delete it to start a new history; until then nothing is added.`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} on ${branch} is not valid JSON (${e instanceof Error ? e.message : String(e)}), so it is not overwritten. ${repair}`);
  }
  const list = typeof parsed === 'object' && parsed !== null ? (parsed as { snapshots?: unknown }).snapshots : undefined;
  if (!Array.isArray(list)) {
    throw new Error(`${file} on ${branch} has no "snapshots" array; not overwriting it. ${repair}`);
  }
  list.forEach((entry, i) => {
    const ok = typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      && typeof (entry as { schema_version?: unknown }).schema_version === 'string'
      && Array.isArray((entry as { functions?: unknown }).functions);
    if (!ok) {
      throw new Error(`${file} on ${branch} has an entry that is not a snapshot (snapshots[${i}] needs schema_version and a functions array), so it is not overwritten. ${repair}`);
    }
  });
  return list;
}

type Octokit = ReturnType<typeof github.getOctokit>;

// readHistory returns the checked snapshots in a history file on the branch (checkedHistory), or
// undefined when the branch or the file does not exist. A file that is not a history throws.
async function readHistory(octokit: Octokit, branch: string, file: string): Promise<unknown[] | undefined> {
  const { owner, repo } = github.context.repo;
  let existing;
  try {
    existing = await octokit.rest.repos.getContent({ owner, repo, path: file, ref: branch });
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
  if (Array.isArray(existing.data) || existing.data.type !== 'file' || !('content' in existing.data)) {
    throw new Error(`${file} on ${branch} is not a file`);
  }
  // For files over 1 MB the Contents API leaves `content` empty; the blob API returns files up
  // to 100 MB. Written compactly (serializeHistory), 200 snapshots of a contract with 20
  // functions are about 775 KB, under the limit; indented, as versions up to v0.2.4 wrote them,
  // about 1.25 MB, which needed the blob API.
  let encoded = existing.data.content;
  if (!encoded && existing.data.size > 0) {
    const blob = await octokit.rest.git.getBlob({ owner, repo, file_sha: existing.data.sha });
    encoded = blob.data.content;
  }
  return checkedHistory(Buffer.from(encoded, 'base64').toString('utf8'), branch, file);
}

// readHistorySnapshots returns the snapshots on the history branch, oldest first, or undefined
// when the branch or the file does not exist (#61: a baseline when the cache has none).
export async function readHistorySnapshots(token: string, branch: string, file: string = HISTORY_FILE): Promise<unknown[] | undefined> {
  return readHistory(github.getOctokit(token), branch, validateHistoryFile(file));
}

// writeHistory writes history.json, and the optional badge.json and trend.svg, in one commit.
// If the branch moves before the ref update, the whole write is retried from the new head, so
// the files never disagree about which snapshot they describe.
async function writeHistory(token: string, branch: string, snapshot: unknown, options: HistoryWriteOptions = {}): Promise<void> {
  const historyFile = options.historyFile || HISTORY_FILE;
  const limit = options.limit ?? HISTORY_LIMIT;
  const badgeContent = options.badge ? badgeJson(options.hasRegression === true, options.execute === true) : undefined;
  const writeBadge = options.badge === true;
  const octokit = github.getOctokit(token);
  const { owner, repo } = github.context.repo;
  const message = `Add Budget Gate snapshot for ${github.context.sha.substring(0, 7)}`;

  let branchExists = true;
  let parentSha: string | undefined;
  let baseTreeSha: string | undefined;
  try {
    const ref = await octokit.rest.repos.getBranch({ owner, repo, branch });
    parentSha = ref.data.commit?.sha;
    baseTreeSha = ref.data.commit?.commit?.tree?.sha;
  } catch (e) {
    if (!isNotFound(e)) throw e;
    branchExists = false;
  }

  let snapshots: unknown[] = [];
  if (branchExists) {
    // A missing file is an empty history; a file that is not a history throws (readHistory).
    snapshots = (await readHistory(octokit, branch, historyFile)) ?? [];
  }

  // A re-run of a default-branch run measures the same commit again (#75). Its snapshot replaces
  // the trailing entry for that commit, so one commit is never charted twice. Only the last entry is
  // compared, and a snapshot without a commit (--new mode, schema 1.0) is always appended.
  const sha = commitShaOf(snapshot);
  const replaces = sha !== '' && snapshots.length > 0 && commitShaOf(snapshots[snapshots.length - 1]) === sha;
  const combined = replaces ? [...snapshots.slice(0, -1), snapshot] : [...snapshots, snapshot];
  const dropped = Math.max(0, combined.length - limit);
  snapshots = combined.slice(-limit);
  const droppedNote = dropped > 0 ? ` (dropped ${dropped} older ${dropped === 1 ? 'snapshot' : 'snapshots'})` : '';
  // Every write rewrites the whole file, so an indented file from an older version is converted
  // here, from the snapshots just read; a concurrent write is retried by appendToHistory.
  const treeEntries: any[] = [
    { path: historyFile, mode: '100644', type: 'blob', content: serializeHistory(snapshots) },
  ];
  if (writeBadge && badgeContent) {
    treeEntries.push({ path: BADGE_FILE, mode: '100644', type: 'blob', content: `${JSON.stringify(badgeContent, null, 2)}\n` });
  }
  if (options.trend) {
    treeEntries.push({ path: TREND_FILE, mode: '100644', type: 'blob', content: renderTrendSvg(snapshots) });
  }

  const tree = await octokit.rest.git.createTree({
    owner,
    repo,
    tree: treeEntries,
    ...(baseTreeSha ? { base_tree: baseTreeSha } : {}),
  });
  const commit = await octokit.rest.git.createCommit({
    owner,
    repo,
    message,
    tree: tree.data.sha,
    parents: parentSha ? [parentSha] : [],
  });

  if (branchExists) {
    await octokit.rest.git.updateRef({ owner, repo, ref: `heads/${branch}`, sha: commit.data.sha, force: false });
    core.info(replaces
      ? `Replaced the snapshot for ${sha.substring(0, 7)} in ${historyFile} on ${branch}, measured again by a re-run (${snapshots.length} snapshots)${droppedNote}.`
      : `Added the snapshot to ${historyFile} on ${branch} (${snapshots.length} snapshots)${droppedNote}.`);
    if (writeBadge) core.info(`Updated ${BADGE_FILE} on ${branch}.`);
    if (options.trend) core.info(`Updated ${TREND_FILE} on ${branch}.`);
  } else {
    await octokit.rest.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha: commit.data.sha });
    core.info(`Created branch ${branch} with ${historyFile} (${snapshots.length} snapshot).`);
  }
}

// commitShaOf reads a snapshot's top-level commit_sha, or '' when it has none.
function commitShaOf(snapshot: unknown): string {
  const sha = typeof snapshot === 'object' && snapshot !== null ? (snapshot as { commit_sha?: unknown }).commit_sha : undefined;
  return typeof sha === 'string' ? sha : '';
}

// canWriteHistory asks the repository API whether the token can push (#74). It returns undefined
// when that cannot be told: no permissions in the answer, or the request failed. It never throws.
export async function canWriteHistory(token: string): Promise<boolean | undefined> {
  try {
    const octokit = github.getOctokit(token);
    const { data } = await octokit.rest.repos.get(github.context.repo);
    const push = (data as { permissions?: { push?: unknown } }).permissions?.push;
    return typeof push === 'boolean' ? push : undefined;
  } catch (e) {
    const status = typeof e === 'object' && e !== null ? (e as { status?: unknown }).status : undefined;
    core.info(`Could not check whether the token can write ${HISTORY_FILE}${status ? ` (HTTP ${status})` : ''}; the write is tried as usual.`);
    return undefined;
  }
}
