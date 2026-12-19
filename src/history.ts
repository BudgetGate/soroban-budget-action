import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import { isNotFound } from './errors';

// The history file the dashboard reads: {"snapshots": [...]} with the oldest snapshot first.
export const HISTORY_FILE = 'history.json';
// Older snapshots are dropped so the file stays small enough to fetch from a browser.
export const HISTORY_LIMIT = 200;

// appendToHistory adds the snapshot to HISTORY_FILE on the history branch. A missing branch is
// created with no parent commit, so it shares no history with the code branches.
export async function appendToHistory(token: string, branch: string, snapshotPath: string): Promise<void> {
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

  const existing = await readHistory(octokit, branch);
  const fileSha = existing?.fileSha;
  const snapshots = [...(existing?.snapshots ?? []), snapshot].slice(-HISTORY_LIMIT);
  const content = Buffer.from(`${JSON.stringify({ snapshots }, null, 2)}\n`).toString('base64');
  await octokit.rest.repos.createOrUpdateFileContents({ owner, repo, path: HISTORY_FILE, branch, message, content, sha: fileSha });
  core.info(`Added the snapshot to ${HISTORY_FILE} on ${branch} (${snapshots.length} snapshots).`);
}
