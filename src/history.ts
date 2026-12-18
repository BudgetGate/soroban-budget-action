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

async function fileShaOnBranch(octokit: any, owner: string, repo: string, branch: string, filePath: string): Promise<string | undefined> {
  try {
    const existing = await octokit.rest.repos.getContent({ owner, repo, path: filePath, ref: branch });
    if (Array.isArray(existing.data) || existing.data.type !== 'file' || !('sha' in existing.data)) {
      return undefined;
    }
    return existing.data.sha;
  } catch (e) {
    if (!isNotFound(e)) {
      // A missing or unreadable secondary file is not fatal for the history write.
      core.warning(`Could not read ${filePath} on ${branch}: ${e}`);
    }
    return undefined;
  }
}

function isWriteConflict(e: unknown): boolean {
  const status = typeof e === 'object' && e !== null ? (e as { status?: unknown }).status : undefined;
  return status === 409 || status === 422;
}

async function writeHistory(token: string, branch: string, snapshot: unknown, options: HistoryWriteOptions = {}): Promise<void> {
  const badgeContent = options.badge ? badgeJson(options.hasRegression === true, options.execute === true) : undefined;
  const writeBadge = options.badge === true;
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
    const snapshots = [snapshot];
    const treeEntries: any[] = [{ path: HISTORY_FILE, mode: '100644', type: 'blob', content: `${JSON.stringify({ snapshots }, null, 2)}\n` }];
    if (writeBadge && badgeContent) {
      treeEntries.push({ path: BADGE_FILE, mode: '100644', type: 'blob', content: `${JSON.stringify(badgeContent, null, 2)}\n` });
    }
    if (options.trend) {
      treeEntries.push({ path: TREND_FILE, mode: '100644', type: 'blob', content: renderTrendSvg(snapshots) });
    }
    const tree = await octokit.rest.git.createTree({ owner, repo, tree: treeEntries });
    const commit = await octokit.rest.git.createCommit({ owner, repo, message, tree: tree.data.sha, parents: [] });
    await octokit.rest.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha: commit.data.sha });
    core.info(`Created branch ${branch} with ${HISTORY_FILE} (${snapshots.length} snapshot).`);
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

  if (writeBadge && badgeContent) {
    const badgeSha = await fileShaOnBranch(octokit, owner, repo, branch, BADGE_FILE);
    const badgeEncoded = Buffer.from(`${JSON.stringify(badgeContent, null, 2)}\n`).toString('base64');
    try {
      await octokit.rest.repos.createOrUpdateFileContents({ owner, repo, path: BADGE_FILE, branch, message, content: badgeEncoded, sha: badgeSha });
      core.info(`Updated ${BADGE_FILE} on ${branch}.`);
    } catch (e) {
      core.warning(`Could not write ${BADGE_FILE} on ${branch}: ${e}`);
    }
  }
  if (options.trend) {
    const trendSha = await fileShaOnBranch(octokit, owner, repo, branch, TREND_FILE);
    const trendEncoded = Buffer.from(renderTrendSvg(snapshots)).toString('base64');
    try {
      await octokit.rest.repos.createOrUpdateFileContents({ owner, repo, path: TREND_FILE, branch, message, content: trendEncoded, sha: trendSha });
      core.info(`Updated ${TREND_FILE} on ${branch}.`);
    } catch (e) {
      core.warning(`Could not write ${TREND_FILE} on ${branch}: ${e}`);
    }
  }
}
