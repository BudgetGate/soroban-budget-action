import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as path from 'path';
import { resolveBaseline, saveBaseline } from './baseline';
import { CommentDetails, commentFooter, commentHeading, commentMarker, failedRunComment, markCommentInProgress, ownCommentMatcher, parsePrHistory, renderPrHistory, reportChanged, upsertReportComment, validateCommentId } from './comment';
import { rejectPullRequestFile } from './committed-files';
import { coreArgs } from './core-args';
import { downloadCore } from './core-binary';
import { appendToHistory, HISTORY_FILE } from './history';
import { reportDir, writeReportFile as writeReportOutput } from './report-file';
import { loadText, noMentions, renderText, RunResult, withText } from './comment-text';
import { Feature, forkPullRequest, requiredPermissions, warnPermission } from './permissions';

// isTruthy accepts the spellings users put in workflow YAML for a boolean input.
export function isTruthy(value: string): boolean {
  const v = (value ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes' || v === 'on';
}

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


// parseFailOnRegression reads fail-on-regression strictly, like execute: true (the default when
// empty) or false. A typo must not quietly stop the check from blocking a merge.
export function parseFailOnRegression(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === '' || v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(`fail-on-regression must be true or false, not ${JSON.stringify(value)}`);
}

function writeReportFile(reportPath: string, report: string): void {
  if (!reportPath) return;
  fs.writeFileSync(reportPath, report.endsWith('\n') ? report : `${report}\n`);
}

// resolveWorkflowRunPr finds the pull request from fields GitHub controls, never only from the
// artifact or its name. workflow_run.pull_requests is empty for fork pull requests, so fall back
// to the open PR for the run's head branch and, if needed, the pull requests for its commit.
async function resolveWorkflowRunPr(token: string, inputPr: string): Promise<number> {
  const payload = github.context.payload;
  const workflowRun = payload.workflow_run;
  let trusted: number | undefined;
  if (payload.pull_request?.number) {
    trusted = payload.pull_request.number;
  } else if (workflowRun) {
    const listed = Array.isArray(workflowRun.pull_requests) ? workflowRun.pull_requests : [];
    const fromPayload = listed.find((p: any) => typeof p?.number === 'number');
    if (fromPayload) {
      trusted = fromPayload.number;
    } else {
      const octokit = github.getOctokit(token);
      const { owner, repo } = github.context.repo;
      const headRepo = workflowRun.head_repository?.full_name;
      const headBranch = workflowRun.head_branch;
      let matches: any[] = [];
      if (headRepo && headBranch) {
        const headOwner = String(headRepo).split('/')[0];
        const result = await octokit.rest.pulls.list({
          owner,
          repo,
          state: 'open',
          head: `${headOwner}:${headBranch}`,
          per_page: 100,
        });
        matches = (result.data || []).filter((p: any) =>
          String(p?.head?.ref || '') === String(headBranch) &&
          String(p?.head?.repo?.full_name || '').toLowerCase() === String(headRepo).toLowerCase());
      }
      if (matches.length === 0 && workflowRun.head_sha) {
        const result = await octokit.rest.repos.listPullRequestsAssociatedWithCommit({
          owner,
          repo,
          commit_sha: workflowRun.head_sha,
        });
        matches = (result.data || []).filter((p: any) =>
          p?.state === 'open' && (!headBranch || String(p?.head?.ref || '') === String(headBranch)));
      }
      if (matches.length === 1) {
        trusted = matches[0].number;
      } else if (matches.length > 1) {
        throw new Error(`Found more than one open pull request for workflow run ${workflowRun.id}; cannot choose one`);
      } else {
        throw new Error(`Could not find an open pull request for workflow run ${workflowRun.id} (${headRepo || 'unknown'}:${headBranch || 'unknown'})`);
      }
    }
  }
  if (!trusted) {
    throw new Error('post-comment needs a workflow_run or pull_request payload to identify the pull request');
  }
  if (inputPr && String(inputPr) !== String(trusted)) {
    throw new Error(`report pr-number ${inputPr} does not match the workflow run's pull request ${trusted}`);
  }
  return trusted;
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
    const badgeEnabled = isTruthy(core.getInput('badge'));
    const trendEnabled = isTruthy(core.getInput('trend-chart'));
    const verifyAttestationEnabled = isTruthy(core.getInput('verify-attestation'));
    const saveOn = (core.getInput('save-on') || 'push').split(',').map((x) => x.trim()).filter(Boolean);
    const baselineBranches = (core.getInput('baseline-branches') || '').split(',').map((x) => x.trim()).filter(Boolean);
    const baselineBranchList = baselineBranches.length ? baselineBranches : [github.context.payload.repository?.default_branch || 'main'];
    const releaseBaseline = core.getInput('baseline-release');
    const overrideLabel = core.getInput('override-label');
    const rawComment = core.getInput('comment');
    const commentMode = rawComment && rawComment !== 'default' ? rawComment : 'always';
    if (!['always', 'on-failure', 'on-change', 'never'].includes(commentMode)) {
      throw new Error(`comment must be always, on-failure, on-change or never, not ${JSON.stringify(rawComment)}`);
    }
    const regressionLabel = core.getInput('regression-label');
    const issueOnRegression = core.getInput('issue-on-regression').trim().toLowerCase() === 'true';
    const checkName = core.getInput('check-name');
    const execute = parseExecute(core.getInput('execute'));
    const failOnRegression = parseFailOnRegression(core.getInput('fail-on-regression'));
    const reportFolder = reportDir(core.getInput('report-dir'));
    // Read before the working directory changes, as paths are from the checkout.
    const headerText = await loadText(token, 'comment-header');
    const footerText = await loadText(token, 'comment-footer');
    const teamText = (body: string, result: RunResult) => {
      const { serverUrl, repo, runId } = github.context;
      const context = { result, commit: github.context.sha || 'unknown', runUrl: `${serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${runId}` };
      return withText(body, renderText(headerText, context, 'comment-header'), renderText(footerText, context, 'comment-footer'));
    };
    // Which permissions the features that are on need, worked out once so that a missing one is
    // explained with the complete list instead of one error after another (#123).
    const features: Feature[] = ['baseline'];
    if (commentMode !== 'never') features.push('comment');
    if (regressionLabel) features.push('label');
    if (checkName) features.push('check');
    if (issueOnRegression) features.push('issue');
    if (historyBranch) features.push('history');
    core.info(`The features that are on need these token permissions: ${requiredPermissions(features).join(', ')}.`);
    const fork = forkPullRequest();
    if (fork) {
      core.info(`This pull request comes from ${fork}. GitHub gives its workflow a read-only token, so the Action does not try to comment, label or create a check run; the report is in the job summary.`);
    }
    const commentId = validateCommentId(core.getInput('comment-id'));
    const postComment = isTruthy(core.getInput('post-comment'));
    const reportPath = core.getInput('report-path');
    const workingDirectory = core.getInput('working-directory');
    if (workingDirectory) {
      const resolved = path.resolve(workingDirectory);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        throw new Error(`working-directory does not exist: ${resolved}`);
      }
      process.chdir(resolved);
      core.info(`Working directory: ${resolved}`);
    }
    if (execute && !fixturePath) {
      throw new Error('execute needs fixture-path: core only submits calls it measured from a fixture.');
    }

    if (postComment) {
      if (!reportPath) {
        throw new Error('post-comment needs report-path');
      }
      const text = fs.readFileSync(reportPath, 'utf8');
      const prNumber = await resolveWorkflowRunPr(token, core.getInput('pr-number'));
      // Never trust comments or a heading coming from the artifact: strip any HTML comments and
      // add our own marker and heading for this comment id.
      const withoutComments = text.replace(/<!--[\s\S]*?-->/g, '');
      const cleaned = withoutComments.replace(/^\s*### 📊 Soroban Resource Budget Report(?:: [A-Za-z0-9._-]+)?\s*\n?/, '').trim();
      if (!cleaned) {
        throw new Error(`report file ${reportPath} has no report text`);
      }
      const limited = cleaned.length > 65000 ? `${cleaned.slice(0, 65000)}\n\n…truncated` : cleaned;
      const report = `${commentMarker(commentId)}\n${commentHeading(commentId)}\n\n${limited}`;
      await upsertReportComment(token, report, commentId, prNumber);
      core.info(`Posted report from ${reportPath} to pull request #${prNumber}.`);
      return;
    }

    // Default binary-version comes from action.yml (0.2.8, the tested core).
    // Download binary if version is specified
    const useRelease = Boolean(binaryVersion && !binaryPath);
    if (useRelease) {
      binaryPath = await downloadCore(binaryVersion, { verifyAttestation: verifyAttestationEnabled, githubToken: token });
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
    if (github.context.payload.pull_request && commentMode === 'always' && !fork) {
      await markCommentInProgress(token, { commitSha: github.context.sha, coreVersion }, commentId);
    }

    const baseline = await resolveBaseline(baselinePath, token, releaseBaseline);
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
      const failedReport = teamText(failedRunComment(exitCode, details, commentId), 'failed');
      await writeSummary(failedReport);
      writeReportFile(reportPath, failedReport);
      writeReportOutput(reportFolder, failedReport);
      if (!fork) {
        try {
          await upsertReportComment(token, failedReport, commentId);
        } catch (e) {
          warnPermission(e, 'update the PR comment', 'comment', token, features);
        }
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
          // The regression is accepted only when the latest event adding the label is found and
          // its actor has write permission or above. Anything uncertain leaves the check failing.
          const events: any[] = [];
          for (let page = 1; page <= 30; page++) {
            const res = await octokit.rest.issues.listEvents({ owner, repo, issue_number: prNumber, per_page: 100, page });
            const data = res.data || [];
            events.push(...data);
            if (data.length < 100) break;
          }
          const labeled = events.reverse().find((e: any) => e.event === 'labeled' && e.label?.name === overrideLabel);
          acceptedBy = labeled?.actor?.login || '';
          acceptedAt = labeled?.created_at || '';
          if (!acceptedBy) {
            core.warning(`Could not find who added the label ${overrideLabel}; not accepting the regression.`);
          } else {
            const perm = await octokit.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: acceptedBy });
            const level = perm?.data?.permission;
            if (level === 'admin' || level === 'write' || level === 'maintain') {
              acceptedOverride = true;
            } else {
              core.warning(`Override label added by ${acceptedBy}, who has ${level || 'no'} permission; not accepting the regression.`);
            }
          }
        }
      } catch (e) {
        core.warning(`Could not check the override label, so the regression stands: ${e}`);
      }
    }
    const overrideNote = acceptedOverride
      ? `\n\n> Accepted via label \`${overrideLabel}\`${acceptedBy ? ` by ${acceptedBy}` : ''}${acceptedAt ? ` on ${acceptedAt}` : ''}.`
      : '';
    // Warn-only mode (#108): the report still shows the regression, and says why it does not block.
    const warnOnlyNote = hasRegression && !acceptedOverride && !failOnRegression
      ? `> **This ${execute ? 'failed check' : 'regression'} does not block the merge:** \`fail-on-regression\` is \`false\` in this workflow, so the step passes with a warning.\n\n`
      : '';
    const note = `${baseline.note ? `${baseline.note}\n\n` : ''}${warnOnlyNote}`;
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
        const marker = commentMarker(commentId);
        const own = (comments as any[])
          .filter((c) => c.body?.includes(marker) && isOwn(c))
          .sort((a, b) => {
            const ta = a.created_at ? Date.parse(a.created_at) : 0;
            const tb = b.created_at ? Date.parse(b.created_at) : 0;
            return ta !== tb ? tb - ta : (b.id || 0) - (a.id || 0);
          })[0];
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
      // Names in core's report come from the fixture, so they must not mention anybody (#120).
      const report = teamText(`${commentMarker(commentId)}\n${commentHeading(commentId)}\n\n![BudgetGate Status](${badgeUrl})\n\n${note}${noMentions(output)}${overrideNote}${historyBlock}\n\n${commentFooter(details)}`, hasRegression && !acceptedOverride ? 'failing' : 'passing');

      // The job summary shows the report on every run, including where a comment cannot be posted.
      await writeSummary(report);
      writeReportFile(reportPath, report);
      writeReportOutput(reportFolder, report);

    // Optional Checks API report (#133).
    if (checkName && token && !fork) {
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
        warnPermission(e, `create check run ${checkName}`, 'check', token, features);
      }
    }

    // Post the markdown table to the PR
    if (github.context.payload.pull_request) {
      // A pull request from a fork gets a read-only token, so the comment fails there. That must
      // not fail the check: the result is decided by core's exit code below.
      let shouldComment = !fork && commentMode !== 'never' && (commentMode !== 'on-failure' || hasRegression);
      if (shouldComment && commentMode === 'on-change') {
        shouldComment = await reportChanged(token, report, commentId);
      }
      if (shouldComment) {
        try {
          await upsertReportComment(token, report, commentId);
        } catch (e) {
          warnPermission(e, 'post the report as a PR comment', 'comment', token, features);
        }
      }
      // Optional PR label on regression (#131).
      if (regressionLabel && token && !fork) {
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
          warnPermission(e, `manage label ${regressionLabel}`, 'label', token, features);
        }
      }
    } else {
      core.info('Not running in a Pull Request context. Skipping comment generation.');
      // Merged code is the new reference, so the snapshot is saved even after a regression.
      if (isDefaultBranchPush() && hasRegression && issueOnRegression && token) {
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
          warnPermission(e, 'open the regression issue', 'issue', token, features);
        }
      }
      const isMergeGroup = github.context.eventName === 'merge_group' || Boolean(github.context.payload.merge_group);
      if (!isMergeGroup && shouldSaveBaseline(saveOn, baselineBranchList)) {
        await saveBaseline(snapshotPath);
        if (historyBranch && isDefaultBranchPush()) {
          try {
            await appendToHistory(token, historyBranch, snapshotPath, {
              badge: badgeEnabled,
              trend: trendEnabled,
              hasRegression,
              execute,
            });
          } catch (e) {
            warnPermission(e, `add the snapshot to ${HISTORY_FILE} on ${historyBranch}`, 'history', token, features);
          }
        }
      }
    }

    const regressionFailed = hasRegression && !acceptedOverride;
    core.setOutput('regression_detected', regressionFailed.toString());

    if (regressionFailed) {
      const message = execute
        ? 'Resource cost regression detected, or a call failed when executed. Check the report for details.'
        : 'Resource cost regression detected! Check the PR comment for details.';
      if (failOnRegression) {
        core.setFailed(message);
      } else {
        // Core's exit code still decided; only the step's outcome changes. regression_detected
        // stays true, so a later step can still act on it.
        core.warning(`${message} Not failing the step, because fail-on-regression is false.`);
      }
    }

  } catch (error) {
    // Anything thrown must fail the step; a non-Error value would otherwise end the run green.
    core.setFailed(error instanceof Error ? error.message : String(error));
  }
}
