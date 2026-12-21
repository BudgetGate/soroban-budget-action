import * as core from '@actions/core';
import * as github from '@actions/github';
import { RunStatus, statusLabel } from './status';

// States a commit status can have. A failed run is "error", not "failure", so tools that read the
// status can tell a regression from a run that could not measure (#206).
export type CommitStatusState = 'success' | 'failure' | 'error';

export function commitStatusState(status: RunStatus): CommitStatusState {
  if (status === 'passing') return 'success';
  if (status === 'regression' || status === 'check-failed') return 'failure';
  return 'error';
}

// The description has the result and the number of functions measured, as the issue asks.
export function commitStatusDescription(status: RunStatus, functionsMeasured: number | undefined, language?: string): string {
  const label = statusLabel(status, language);
  const count = functionsMeasured === undefined
    ? 'no snapshot written'
    : `${functionsMeasured} function${functionsMeasured === 1 ? '' : 's'} measured`;
  return `${label}: ${count}`;
}

export async function writeCommitStatus(
  token: string,
  context: string,
  sha: string,
  state: CommitStatusState,
  description: string,
): Promise<void> {
  const octokit = github.getOctokit(token);
  const { serverUrl, repo, runId } = github.context;
  const targetUrl = `${serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${runId}`;
  await octokit.rest.repos.createCommitStatus({
    owner: repo.owner,
    repo: repo.repo,
    sha,
    state,
    context,
    description,
    target_url: targetUrl,
  });
  core.info(`Wrote commit status ${context}: ${state} (${description}).`);
}
