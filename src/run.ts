import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import { resolveBaseline, saveBaseline } from './baseline';
import { commentMarker, failedRunComment, reportBody, upsertReportComment, validateCommentId } from './comment';
import { rejectPullRequestFile } from './committed-files';
import { coreArgs } from './core-args';
import { downloadCore } from './core-binary';
import { appendToHistory, HISTORY_FILE } from './history';

// writeSummary adds text to the job summary. A failure to write it is a warning.
async function writeSummary(text: string): Promise<void> {
  try {
    await core.summary.addRaw(text).write();
  } catch (e) {
    core.warning(`Could not write the job summary: ${e}`);
  }
}

// isDefaultBranchPush is true for a push to the repository's default branch.
function isDefaultBranchPush(): boolean {
  const defaultBranch: string | undefined = github.context.payload.repository?.default_branch;
  if (defaultBranch) {
    return github.context.ref === `refs/heads/${defaultBranch}`;
  }
  return github.context.ref === 'refs/heads/main' || github.context.ref === 'refs/heads/master';
}

// parseExecute reads the execute input. Anything but true or false fails the run, so a typo cannot
// silently turn the check off.
export function parseExecute(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === '' || v === 'false') {
    return false;
  }
  if (v === 'true') {
    return true;
  }
  throw new Error(`execute must be true or false, not ${JSON.stringify(value)}`);
}

export function isTruthy(value: string): boolean {
  const v = (value ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes' || v === 'on';
}

export async function run(): Promise<void> {
  try {
    const token = core.getInput('github-token');
    const baselinePath = core.getInput('baseline-path') || 'baseline.json';
    const newPath = core.getInput('new-path');
    const fixturePath = core.getInput('fixture-path');
    const rpcUrl = core.getInput('rpc-url');
    // Provider URLs often embed an API key, and the runner logs core's command line. Masking it
    // covers a URL that did not come straight from a secret (a variable, or one built from parts).
    if (rpcUrl) {
      core.setSecret(rpcUrl);
    }
    let binaryPath = core.getInput('binary-path');
    const binaryVersion = core.getInput('binary-version');
    const historyBranch = core.getInput('history-branch');
    const commentId = validateCommentId(core.getInput('comment-id'));
    const execute = parseExecute(core.getInput('execute'));
    const postComment = isTruthy(core.getInput('post-comment'));
    if (postComment) {
      const token = core.getInput('github-token');
      const reportPath = core.getInput('report-path');
      const claimedPr = core.getInput('pr-number');
      const fs = await import('fs');
      const text = fs.readFileSync(reportPath, 'utf8');
      // The PR number comes from the trusted workflow_run payload, never from the artifact.
      const trustedPr = github.context.payload.workflow_run?.pull_requests?.[0]?.number
        ?? github.context.payload.pull_request?.number;
      if (claimedPr && trustedPr && String(claimedPr) !== String(trustedPr)) {
        throw new Error(`report pr-number ${claimedPr} does not match the workflow run's pull request ${trustedPr}`);
      }
      const prNumber = trustedPr ?? (claimedPr ? Number(claimedPr) : undefined);
      if (!prNumber) {
        throw new Error('post-comment needs a pull request number');
      }
      // Never trust a marker coming from the artifact: strip any and add our own.
      const cleaned = text.replace(/<!--\s*budgetgate-report[^>]*-->/g, '').trim();
      const report = `${commentMarker(commentId)}\n${cleaned}`;
      // Temporarily set payload.pull_request so upsertReportComment can post.
      const payload = github.context.payload;
      if (!payload.pull_request) {
        (github.context as any).payload = { ...payload, pull_request: { number: prNumber, base: { sha: '' } } };
      }
      await upsertReportComment(token, report, commentId);
      return;
    }
    if (execute && !fixturePath) {
      throw new Error('execute needs fixture-path: core only submits calls it measured from a fixture.');
    }

    // Download binary if version is specified
    const useRelease = Boolean(binaryVersion && !binaryPath);
    if (useRelease) {
      binaryPath = await downloadCore(binaryVersion);
    } else if (!binaryPath) {
      binaryPath = './budget-core';
    }

    if (!useRelease) {
      await rejectPullRequestFile(binaryPath, 'The core binary', 'Use binary-version, or build core in an earlier step without committing it.');
    }
    if (!fixturePath) {
      await rejectPullRequestFile(newPath || 'new.json', 'The new snapshot', 'Write it in an earlier step without committing it, or use fixture-path.');
    }

    const baseline = await resolveBaseline(baselinePath, token);
    core.info(`Running Soroban Budget Guard Core against ${baseline.path}`);

    let output = '';
    let errorOutput = '';

    const options: exec.ExecOptions = {};
    options.listeners = {
      stdout: (data: Buffer) => {
        output += data.toString();
      },
      stderr: (data: Buffer) => {
        errorOutput += data.toString();
      }
    };

    options.ignoreReturnCode = true;

    // The snapshot core compares against the baseline; it becomes the next baseline on the default branch.
    const snapshotPath = fixturePath ? 'new.json' : newPath || 'new.json';
    const args = coreArgs({ baselinePath: baseline.path, snapshotPath, fixturePath, rpcUrl, commitSha: github.context.sha, execute });

    const exitCode = await exec.exec(binaryPath, args, options);

    // Core exits 0 when nothing regressed, 1 on a regression, and 2 when it could not compare
    // (bad input, RPC failure, ...). Only its exit code decides; the report text is not parsed.
    if (exitCode !== 0 && exitCode !== 1) {
      core.setOutput('regression_detected', 'false');
      const detail = errorOutput.trim() || 'no error output';
      core.setFailed(`soroban-budget-core failed with exit code ${exitCode}: ${detail}`);
      // The same note as the comment, never core's stderr: it can contain the RPC URL.
      await writeSummary(failedRunComment(exitCode, commentId));
      try {
        await upsertReportComment(token, failedRunComment(exitCode, commentId), commentId);
      } catch (e) {
        core.warning(`Could not update the PR comment: ${e}`);
      }
      return;
    }
    if (errorOutput.trim()) {
      core.info(errorOutput.trim());
    }

    const hasRegression = exitCode === 1;
    core.info(hasRegression ? 'Regression found. Generating PR comment...' : 'No regression. Generating PR comment...');

    // With execute, exit 1 can also mean a call failed on the network; the report says which.
    const failedBadge = execute ? 'Check%20Failed' : 'Regression%20Detected';
    const badgeUrl = hasRegression
      ? `https://img.shields.io/badge/BudgetGate-${failedBadge}-red`
      : 'https://img.shields.io/badge/BudgetGate-Passing-success';
    const note = baseline.note ? `${baseline.note}\n\n` : '';
    const report = reportBody(output, badgeUrl, note, '', commentId);

    // The job summary shows the report on every run, including where a comment cannot be posted.
    await writeSummary(report);

    // Post the markdown table to the PR
    if (github.context.payload.pull_request) {
      // A pull request from a fork gets a read-only token, so the comment fails there. That must
      // not fail the check: the result is decided by core's exit code below.
      try {
        await upsertReportComment(token, report, commentId);
      } catch (e) {
        core.warning(`Could not post the report as a PR comment (pull requests from forks get a read-only token); it is in the job summary. ${e}`);
      }
    } else {
      core.info('Not running in a Pull Request context. Skipping comment generation.');
      // Merged code is the new reference, so the snapshot is saved even after a regression.
      // A merge queue run tests a temporary commit that may never land, so nothing is saved.
      if (github.context.eventName !== 'merge_group' && isDefaultBranchPush()) {
        await saveBaseline(snapshotPath);
        if (historyBranch) {
          try {
            await appendToHistory(token, historyBranch, snapshotPath);
          } catch (e) {
            core.warning(`Could not add the snapshot to ${HISTORY_FILE} on ${historyBranch}: ${e}`);
          }
        }
      }
    }

    core.setOutput('regression_detected', hasRegression.toString());

    if (hasRegression) {
      core.setFailed(execute
        ? 'Resource cost regression detected, or a call failed when executed. Check the report for details.'
        : 'Resource cost regression detected! Check the PR comment for details.');
    }

  } catch (error) {
    // Anything thrown must fail the step; a non-Error value would otherwise end the run green.
    core.setFailed(error instanceof Error ? error.message : String(error));
  }
}
