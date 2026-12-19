import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import { isNotFound } from './errors';

// The history file the dashboard reads: {"snapshots": [...]} with the oldest snapshot first.
export const HISTORY_FILE = 'history.json';
// Older snapshots are dropped so the file stays small enough to fetch from a browser.
export const HISTORY_LIMIT = 200;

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
export async function appendToHistory(token: string, branch: string, snapshotPath: string, historyFile: string = HISTORY_FILE): Promise<void> {
  const targetFile = validateHistoryFile(historyFile);
  const snapshot: unknown = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  // Two default-branch runs can write at once. The loser's write is rejected (409 for a stale
  // file sha, 422 for a branch that now exists), so it reads the history again and retries.
  for (let attempt = 1; ; attempt++) {
    try {
      await writeHistory(token, branch, snapshot, targetFile);
      return;
    } catch (e) {
      if (!isWriteConflict(e) || attempt >= HISTORY_WRITE_ATTEMPTS) throw e;
      core.info(`${targetFile} on ${branch} changed while it was being updated; retrying (attempt ${attempt + 1} of ${HISTORY_WRITE_ATTEMPTS}).`);
    }
  }
}

const HISTORY_WRITE_ATTEMPTS = 3;

function isWriteConflict(e: unknown): boolean {
  const status = typeof e === 'object' && e !== null ? (e as { status?: unknown }).status : undefined;
  return status === 409 || status === 422;
}

async function writeHistory(token: string, branch: string, snapshot: unknown, historyFile: string): Promise<void> {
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
    const tree = await octokit.rest.git.createTree({ owner, repo, tree: [{ path: historyFile, mode: '100644', type: 'blob', content }] });
    const commit = await octokit.rest.git.createCommit({ owner, repo, message, tree: tree.data.sha, parents: [] });
    await octokit.rest.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha: commit.data.sha });
    core.info(`Created branch ${branch} with ${historyFile} (1 snapshot).`);
    return;
  }

  let snapshots: unknown[] = [];
  let fileSha: string | undefined;
  try {
    const existing = await octokit.rest.repos.getContent({ owner, repo, path: historyFile, ref: branch });
    if (Array.isArray(existing.data) || existing.data.type !== 'file' || !('content' in existing.data)) {
      throw new Error(`${historyFile} on ${branch} is not a file`);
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
      throw new Error(`${historyFile} on ${branch} has no "snapshots" array; not overwriting it`);
    }
    snapshots = list;
    fileSha = existing.data.sha;
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }

  snapshots = [...snapshots, snapshot].slice(-HISTORY_LIMIT);
  const content = Buffer.from(`${JSON.stringify({ snapshots }, null, 2)}\n`).toString('base64');
  await octokit.rest.repos.createOrUpdateFileContents({ owner, repo, path: historyFile, branch, message, content, sha: fileSha });
  core.info(`Added the snapshot to ${historyFile} on ${branch} (${snapshots.length} snapshots).`);
}
