import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import { resolveBaseline, saveBaseline } from './baseline';
import { COMMENT_MARKER, CommentDetails, commentFooter, failedRunComment, markCommentInProgress, ownCommentMatcher, parsePrHistory, renderPrHistory, reportChanged, upsertReportComment } from './comment';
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


// isTruthy accepts the spellings users put in workflow YAML for a boolean input.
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
    let binaryVersion = core.getInput('binary-version');
    const historyBranch = core.getInput('history-branch');
    const rawComment = core.getInput('comment');
    const commentMode = rawComment && rawComment !== 'default' ? rawComment : 'always';
    if (!['always', 'on-failure', 'on-change', 'never'].includes(commentMode)) {
      throw new Error(`comment must be always, on-failure, on-change or never, not ${JSON.stringify(rawComment)}`);
    }
    const regressionLabel = core.getInput('regression-label');
    const issueOnRegression = core.getInput('issue-on-regression').trim().toLowerCase() === 'true';
    const checkName = core.getInput('check-name');
    const execute = parseExecute(core.getInput('execute'));
    if (execute && !fixturePath) {
      throw new Error('execute needs fixture-path: core only submits calls it measured from a fixture.');
    }

    // Default binary-version comes from action.yml (0.2.8, the tested core).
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

    let coreVersion = 'unknown';
    try {
      const ver = await exec.getExecOutput(binaryPath, ['--version'], { silent: true, ignoreReturnCode: true });
      if (ver.exitCode === 0) {
        const v = (ver.stdout || '').trim();
        if (v) coreVersion = v;
      }
    } catch {
      coreVersion = 'unknown';
    }

    // Only in `always` mode is the comment certain to be rewritten by this run; in the other modes
    // the note could stay on a comment this run leaves alone.
    if (github.context.payload.pull_request && commentMode === 'always') {
      await markCommentInProgress(token);
    }

    const baseline = await resolveBaseline(baselinePath, token);
    // Show the baseline's commit and age in the report (issue #117). Invalid JSON is left for core.
    try {
      const raw = fs.readFileSync(baseline.path, 'utf8');
      const parsed = JSON.parse(raw) as { commit_sha?: unknown; generated_at?: unknown };
      const commitRaw = typeof parsed.commit_sha === 'string' ? parsed.commit_sha : '';
      const generatedRaw = typeof parsed.generated_at === 'string' ? parsed.generated_at : '';
      const commit = commitRaw ? commitRaw.replace(/[`*_[\]]/g, '\\$&') : 'unknown';
      const ms = generatedRaw ? Date.parse(generatedRaw) : NaN;
      const ageDays = Number.isFinite(ms) ? Math.floor((Date.now() - ms) / 86400000) : NaN;
      const ageText = Number.isFinite(ageDays) ? `${ageDays} day${ageDays === 1 ? '' : 's'}` : 'unknown';
      let line = `Baseline commit: \`${commit}\`, age: ${ageText}.`;
      if (Number.isFinite(ageDays) && ageDays > 7) {
        line += ' Hint: run the workflow on default-branch pushes to refresh the baseline.';
      }
      baseline.note = baseline.note ? `${baseline.note}\n\n${line}` : line;
    } catch {
      // Not valid JSON or unreadable: leave it for core to report.
    }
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
      const details: CommentDetails = { commitSha: github.context.sha, coreVersion };
      await writeSummary(failedRunComment(exitCode, details));
      try {
        await upsertReportComment(token, failedRunComment(exitCode, details));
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
    // PR history (#119): read the previous comment's hidden data and append this run.
    let historySection = '';
    let historyHidden = '';
    if (github.context.payload.pull_request) {
      let previous: ReturnType<typeof parsePrHistory> = [];
      try {
        const octokit = github.getOctokit(token);
        const issue = { owner: github.context.repo.owner, repo: github.context.repo.repo, issue_number: github.context.payload.pull_request.number };
        const comments = await octokit.paginate(octokit.rest.issues.listComments, { ...issue, per_page: 100 });
        const isOwn = await ownCommentMatcher(octokit);
        const own = (comments as any[]).find((c) => c.body?.includes(COMMENT_MARKER) && isOwn(c));
        if (own?.body) previous = parsePrHistory(own.body);
      } catch {
        previous = [];
      }
      let totalCpu: number | null = null;
      try {
        const parsed = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { functions?: Array<{ cpu_instructions?: unknown; cpu?: unknown }> };
        if (Array.isArray(parsed.functions)) {
          let sum = 0;
          let found = false;
          for (const f of parsed.functions) {
            const v = f.cpu_instructions ?? f.cpu;
            if (typeof v === 'number' && Number.isFinite(v)) { sum += v; found = true; }
          }
          if (found) totalCpu = sum;
        }
      } catch {
        totalCpu = null;
      }
      const merged = [...previous, { commit: github.context.sha, cpu: totalCpu, result: (hasRegression ? 'fail' : 'pass') as 'pass' | 'fail' }].slice(-5);
      historySection = renderPrHistory(merged);
      historyHidden = `<!-- budgetgate-pr-history:${JSON.stringify(merged)} -->`;
    }
    const historyBlock = historySection ? `\n\n${historySection}\n${historyHidden}` : '';
    const details: CommentDetails = { commitSha: github.context.sha, coreVersion };
    const report = `${COMMENT_MARKER}\n### 📊 Soroban Resource Budget Report\n\n![BudgetGate Status](${badgeUrl})\n\n${note}${output}${historyBlock}\n\n${commentFooter(details)}`;

    // The job summary shows the report on every run, including where a comment cannot be posted.
    await writeSummary(report);

    // Optional Checks API report (#133).
    if (checkName && token) {
      const sha = github.context.payload.pull_request?.head?.sha ?? github.context.sha;
      const hasBaseline = !baseline.note?.includes('No baseline found');
      const conclusion = !hasBaseline ? 'neutral' : (hasRegression ? 'failure' : 'success');
      const octokit = github.getOctokit(token);
      try {
        await octokit.rest.checks.create({
          owner: github.context.repo.owner,
          repo: github.context.repo.repo,
          name: checkName,
          head_sha: sha,
          status: 'completed',
          conclusion: conclusion as 'success' | 'failure' | 'neutral',
          output: {
            title: checkName,
            summary: report.length > 65000 ? report.slice(0, 65000) + '\n\n…truncated' : report,
          },
        });
      } catch (e) {
        core.warning(`Could not create check run ${checkName}: ${e}`);
      }
    }

    // Post the markdown table to the PR
    if (github.context.payload.pull_request) {
      // A pull request from a fork gets a read-only token, so the comment fails there. That must
      // not fail the check: the result is decided by core's exit code below.
      let shouldComment = commentMode !== 'never' && (commentMode !== 'on-failure' || hasRegression);
      if (shouldComment && commentMode === 'on-change') {
        shouldComment = await reportChanged(token, report);
      }
      if (shouldComment) {
        try {
          await upsertReportComment(token, report);
        } catch (e) {
          core.warning(`Could not post the report as a PR comment (pull requests from forks get a read-only token); it is in the job summary. ${e}`);
        }
      }
      // Optional PR label on regression (#131).
      if (regressionLabel && token) {
        const pr = github.context.payload.pull_request;
        const octokit = github.getOctokit(token);
        try {
          try {
            await octokit.rest.issues.createLabel({ owner: github.context.repo.owner, repo: github.context.repo.repo, name: regressionLabel });
          } catch {
            // label may already exist
          }
          if (hasRegression) {
            await octokit.rest.issues.addLabels({ owner: github.context.repo.owner, repo: github.context.repo.repo, issue_number: pr.number, labels: [regressionLabel] });
          } else {
            await octokit.rest.issues.removeLabel({ owner: github.context.repo.owner, repo: github.context.repo.repo, issue_number: pr.number, name: regressionLabel }).catch(() => undefined);
          }
        } catch (e) {
          core.warning(`Could not manage label ${regressionLabel}: ${e}`);
        }
      }
    } else {
      core.info('Not running in a Pull Request context. Skipping comment generation.');
      // Merged code is the new reference, so the snapshot is saved even after a regression.
      if (isDefaultBranchPush()) {
        if (hasRegression && issueOnRegression && token) {
          const octokit = github.getOctokit(token);
          const marker = '<!-- budgetgate-regression-issue -->';
          try {
            const issues = await octokit.rest.issues.listForRepo({ owner: github.context.repo.owner, repo: github.context.repo.repo, state: 'open', labels: undefined, per_page: 100 });
            const existing = issues.data.find((i: { body?: string | null }) => i.body?.includes(marker));
            const body = `${marker}\n### Soroban budget regression on default branch\n\n${report}\n\nCommit: ${github.context.sha}\nRun: ${github.context.serverUrl}/${github.context.repo.owner}/${github.context.repo.repo}/actions/runs/${github.context.runId}`;
            if (existing) {
              await octokit.rest.issues.update({ owner: github.context.repo.owner, repo: github.context.repo.repo, issue_number: existing.number, body });
            } else {
              await octokit.rest.issues.create({ owner: github.context.repo.owner, repo: github.context.repo.repo, title: 'BudgetGate: regression on default branch', body });
            }
          } catch (e) {
            core.warning(`Could not open regression issue: ${e}`);
          }
        }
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
