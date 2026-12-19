import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import { isNotFound } from './errors';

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

// appendToHistory adds the snapshot to HISTORY_FILE on the history branch. A missing branch is
// created with no parent commit, so it shares no history with the code branches.
export async function appendToHistory(token: string, branch: string, snapshotPath: string, limit: number = HISTORY_LIMIT): Promise<void> {
  const snapshot: unknown = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  // Two default-branch runs can write at once. The loser's write is rejected (409 for a stale
  // file sha, 422 for a branch that now exists), so it reads the history again and retries.
  for (let attempt = 1; ; attempt++) {
    try {
      await writeHistory(token, branch, snapshot, limit);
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

async function writeHistory(token: string, branch: string, snapshot: unknown, limit: number = HISTORY_LIMIT): Promise<void> {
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

  const combined = [...snapshots, snapshot];
  const dropped = Math.max(0, combined.length - limit);
  snapshots = combined.slice(-limit);
  const content = Buffer.from(`${JSON.stringify({ snapshots }, null, 2)}\n`).toString('base64');
  await octokit.rest.repos.createOrUpdateFileContents({ owner, repo, path: HISTORY_FILE, branch, message, content, sha: fileSha });
  const droppedNote = dropped > 0 ? ` (dropped ${dropped} older ${dropped === 1 ? 'snapshot' : 'snapshots'})` : '';
  core.info(`Added the snapshot to ${HISTORY_FILE} on ${branch} (${snapshots.length} snapshots)${droppedNote}.`);
}
