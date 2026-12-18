import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import { resolveBaseline, saveBaseline } from './baseline';
import { COMMENT_MARKER, failedRunComment, upsertReportComment } from './comment';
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

// matchesBranchPattern supports simple glob patterns with '*'.
function matchesBranchPattern(branch: string, pattern: string): boolean {
  if (pattern === branch) return true;
  if (!pattern.includes('*')) return false;
  const re = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  return re.test(branch);
}

// shouldSaveBaseline decides whether a baseline is saved on this run.
function shouldSaveBaseline(saveOn: string[], baselineBranches: string[]): boolean {
  const eventName = github.context.eventName || 'push';
  if (!saveOn.includes(eventName)) {
    core.info(`Not saving a baseline: event "${eventName}" is not in save-on (${saveOn.join(', ')}).`);
    return false;
  }
  const branch = (github.context.ref || '').replace('refs/heads/', '');
  const ok = baselineBranches.some((p) => matchesBranchPattern(branch, p));
  if (!ok) {
    core.info(`Not saving a baseline: branch "${branch}" is not in baseline-branches.`);
  }
  return ok;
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
    const saveOn = (core.getInput('save-on') || 'push').split(',').map((x) => x.trim()).filter(Boolean);
    const baselineBranches = (core.getInput('baseline-branches') || '').split(',').map((x) => x.trim()).filter(Boolean);
    const baselineBranchList = baselineBranches.length ? baselineBranches : [github.context.payload.repository?.default_branch || 'main'];
    const releaseBaseline = core.getInput('baseline-release');
    const overrideLabel = core.getInput('override-label');
    const execute = parseExecute(core.getInput('execute'));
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

    const baseline = await resolveBaseline(baselinePath, token, releaseBaseline);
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
      await writeSummary(failedRunComment(exitCode));
      try {
        await upsertReportComment(token, failedRunComment(exitCode));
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
    // Override label: a trusted maintainer can accept a regression on a pull request.
    let acceptedOverride = false;
    let acceptedBy = '';
    let acceptedAt = '';
    if (hasRegression && overrideLabel && github.context.payload.pull_request) {
      try {
        const octokit = github.getOctokit(token);
        const { owner, repo } = github.context.repo;
        const prNumber = github.context.payload.pull_request.number;
        const prData = await octokit.rest.pulls.get({ owner, repo, pull_number: prNumber });
        const labels = (prData.data.labels || []).map((l: any) => l.name);
        if (labels.includes(overrideLabel)) {
          try {
            const events = await octokit.rest.issues.listEvents({ owner, repo, issue_number: prNumber, per_page: 100 });
            const labeled = (events.data || []).reverse().find((e: any) => e.event === 'labeled' && e.label?.name === overrideLabel);
            if (labeled) {
              acceptedBy = labeled.actor?.login || '';
              acceptedAt = labeled.created_at || '';
              // Only someone with write permission or above may accept a regression.
              if (acceptedBy) {
                const checkPerm = octokit?.rest?.repos?.getCollaboratorPermissionLevel;
                if (typeof checkPerm === 'function') {
                  try {
                    const perm = await checkPerm.call(octokit.rest.repos, { owner, repo, username: acceptedBy });
                    const level = perm?.data?.permission;
                    if (level === 'admin' || level === 'write' || level === 'maintain') {
                      acceptedOverride = true;
                    } else {
                      core.warning(`Override label added by ${acceptedBy}, who has ${level || 'no'} permission; not accepting the regression.`);
                    }
                  } catch (e) {
                    core.warning(`Could not check ${acceptedBy}'s permission: ${e}`);
                  }
                } else {
                  // No permission API available (e.g. older client); trust the label.
                  acceptedOverride = true;
                }
              }
            } else {
              // No labeled event found; fall back to allowing the override.
              acceptedOverride = true;
            }
          } catch (e) {
            core.info(`Could not read the label event: ${e}`);
            acceptedOverride = true;
          }
        }
      } catch (e) {
        core.warning(`Could not read pull request labels: ${e}`);
      }
    }
    const overrideNote = acceptedOverride
      ? `\n\n> Accepted via label \`${overrideLabel}\`${acceptedBy ? ` by ${acceptedBy}` : ''}${acceptedAt ? ` on ${acceptedAt}` : ''}.`
      : '';
    const note = baseline.note ? `${baseline.note}\n\n` : '';
    const report = `${COMMENT_MARKER}\n### 📊 Soroban Resource Budget Report\n\n![BudgetGate Status](${badgeUrl})\n\n${note}${output}${overrideNote}\n\n*Generated by BudgetGate*`;

    // The job summary shows the report on every run, including where a comment cannot be posted.
    await writeSummary(report);

    // Post the markdown table to the PR
    if (github.context.payload.pull_request) {
      // A pull request from a fork gets a read-only token, so the comment fails there. That must
      // not fail the check: the result is decided by core's exit code below.
      try {
        await upsertReportComment(token, report);
      } catch (e) {
        core.warning(`Could not post the report as a PR comment (pull requests from forks get a read-only token); it is in the job summary. ${e}`);
      }
    } else {
      core.info('Not running in a Pull Request context. Skipping comment generation.');
      // Merged code is the new reference, so the snapshot is saved even after a regression.
      if (shouldSaveBaseline(saveOn, baselineBranchList)) {
        await saveBaseline(snapshotPath);
        if (historyBranch && isDefaultBranchPush()) {
          try {
            await appendToHistory(token, historyBranch, snapshotPath);
          } catch (e) {
            core.warning(`Could not add the snapshot to ${HISTORY_FILE} on ${historyBranch}: ${e}`);
          }
        }
      }
    }

    const regressionFailed = hasRegression && !acceptedOverride;
    core.setOutput('regression_detected', regressionFailed.toString());

    if (regressionFailed) {
      core.setFailed(execute
        ? 'Resource cost regression detected, or a call failed when executed. Check the report for details.'
        : 'Resource cost regression detected! Check the PR comment for details.');
    }

  } catch (error) {
    // Anything thrown must fail the step; a non-Error value would otherwise end the run green.
    core.setFailed(error instanceof Error ? error.message : String(error));
  }
}
