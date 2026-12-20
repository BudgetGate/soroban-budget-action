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

// appendToHistory adds the snapshot to HISTORY_FILE on the history branch. A missing branch is
// created with no parent commit, so it shares no history with the code branches.
export interface HistoryWriteOptions {
  badge?: boolean;
  trend?: boolean;
  hasRegression?: boolean;
  execute?: boolean;
}

export async function appendToHistory(token: string, branch: string, snapshotPath: string, options: HistoryWriteOptions = {}): Promise<void> {
  const snapshot: unknown = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  // Two default-branch runs can write at once. The loser's write is rejected (409 for a stale
  // file sha, 422 for a branch that now exists), so it reads the history again and retries.
  for (let attempt = 1; ; attempt++) {
    try {
      await writeHistory(token, branch, snapshot, options);
      return;
    } catch (e) {
      if (!isWriteConflict(e) || attempt >= HISTORY_WRITE_ATTEMPTS) throw e;
      core.info(`${HISTORY_FILE} on ${branch} changed while it was being updated; retrying (attempt ${attempt + 1} of ${HISTORY_WRITE_ATTEMPTS}).`);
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

type Octokit = ReturnType<typeof github.getOctokit>;

// readHistory returns the snapshots in HISTORY_FILE on the branch and the file's blob sha, or
// undefined when the branch or the file does not exist. A file that is not a history throws.
async function readHistory(octokit: Octokit, branch: string): Promise<{ snapshots: unknown[]; fileSha: string } | undefined> {
  const { owner, repo } = github.context.repo;
  let existing;
  try {
    existing = await octokit.rest.repos.getContent({ owner, repo, path: HISTORY_FILE, ref: branch });
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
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
  return { snapshots: list, fileSha: existing.data.sha };
}

// readHistorySnapshots returns the snapshots on the history branch, oldest first, or undefined
// when the branch or HISTORY_FILE does not exist (#61: a baseline when the cache has none).
export async function readHistorySnapshots(token: string, branch: string): Promise<unknown[] | undefined> {
  return (await readHistory(github.getOctokit(token), branch))?.snapshots;
}

// writeHistory writes history.json, and the optional badge.json and trend.svg, in one commit.
// If the branch moves before the ref update, the whole write is retried from the new head, so
// the files never disagree about which snapshot they describe.
async function writeHistory(token: string, branch: string, snapshot: unknown, options: HistoryWriteOptions = {}): Promise<void> {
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
    snapshots = (await readHistory(octokit, branch))?.snapshots ?? [];
  }

  snapshots = [...snapshots, snapshot].slice(-HISTORY_LIMIT);
  const treeEntries: any[] = [
    { path: HISTORY_FILE, mode: '100644', type: 'blob', content: `${JSON.stringify({ snapshots }, null, 2)}\n` },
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
    core.info(`Added the snapshot to ${HISTORY_FILE} on ${branch} (${snapshots.length} snapshots).`);
    if (writeBadge) core.info(`Updated ${BADGE_FILE} on ${branch}.`);
    if (options.trend) core.info(`Updated ${TREND_FILE} on ${branch}.`);
  } else {
    await octokit.rest.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha: commit.data.sha });
    core.info(`Created branch ${branch} with ${HISTORY_FILE} (${snapshots.length} snapshot).`);
  }
}
