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
export function checkedHistory(text: string, branch: string): unknown[] {
  const repair = `Repair it in a commit on ${branch} (it must stay {"snapshots": [...]}, oldest first), or delete it to start a new history; until then nothing is added.`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${HISTORY_FILE} on ${branch} is not valid JSON (${e instanceof Error ? e.message : String(e)}), so it is not overwritten. ${repair}`);
  }
  const list = typeof parsed === 'object' && parsed !== null ? (parsed as { snapshots?: unknown }).snapshots : undefined;
  if (!Array.isArray(list)) {
    throw new Error(`${HISTORY_FILE} on ${branch} has no "snapshots" array; not overwriting it. ${repair}`);
  }
  list.forEach((entry, i) => {
    const ok = typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      && typeof (entry as { schema_version?: unknown }).schema_version === 'string'
      && Array.isArray((entry as { functions?: unknown }).functions);
    if (!ok) {
      throw new Error(`${HISTORY_FILE} on ${branch} has an entry that is not a snapshot (snapshots[${i}] needs schema_version and a functions array), so it is not overwritten. ${repair}`);
    }
  });
  return list;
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
    const content = serializeHistory([snapshot]);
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
    // to 100 MB. Written compactly (serializeHistory), 200 snapshots of a contract with 20
    // functions are about 775 KB, under the limit; indented, as versions up to v0.2.4 wrote them,
    // about 1.25 MB, which needed the blob API.
    let encoded = existing.data.content;
    if (!encoded && existing.data.size > 0) {
      const blob = await octokit.rest.git.getBlob({ owner, repo, file_sha: existing.data.sha });
      encoded = blob.data.content;
    }
    snapshots = checkedHistory(Buffer.from(encoded, 'base64').toString('utf8'), branch);
    fileSha = existing.data.sha;
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }

  snapshots = [...snapshots, snapshot].slice(-HISTORY_LIMIT);
  // Every write rewrites the whole file, so an indented file from an older version is converted
  // here, from the snapshots just read; a concurrent write is retried by appendToHistory.
  const content = Buffer.from(serializeHistory(snapshots)).toString('base64');
  await octokit.rest.repos.createOrUpdateFileContents({ owner, repo, path: HISTORY_FILE, branch, message, content, sha: fileSha });
  core.info(`Added the snapshot to ${HISTORY_FILE} on ${branch} (${snapshots.length} snapshots).`);
}
