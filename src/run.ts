import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as path from 'path';
import { Baseline, isRealBaseline, resolveBaseline, saveBaseline } from './baseline';
import { CommentDetails, commentFooter, commentHeading, commentMarker, failedRunComment, markCommentInProgress, ownCommentMatcher, parsePrHistory, renderPrHistory, reportChanged, upsertReportComment, validateCommentId } from './comment';
import { rejectPullRequestFile } from './committed-files';
import { coreArgs } from './core-args';
import { downloadCore } from './core-binary';
import { appendToHistory, HISTORY_FILE } from './history';
import { debugInputs, Phases } from './phases';
import { setSnapshotOutputs } from './snapshot-output';
import { runStatus, statusHeader, statusText } from './status';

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


// baselineFacts reads the commit and the measurement time a baseline records. The report's
// baseline line and the baseline-* outputs both come from it, so they cannot disagree (#113). A
// commit_sha of "dynamic" (snapshots made before core recorded commits) counts as unknown.
export function baselineFacts(baseline: Baseline, now = Date.now()): { commit: string; generatedAt: string; ageDays?: number } {
  let parsed: { commit_sha?: unknown; generated_at?: unknown } = {};
  try {
    parsed = JSON.parse(fs.readFileSync(baseline.path, 'utf8'));
  } catch {
    // Not valid JSON or unreadable: core reports it.
  }
  const recorded = typeof parsed?.commit_sha === 'string' && parsed.commit_sha !== 'dynamic' ? parsed.commit_sha : '';
  const generatedAt = typeof parsed?.generated_at === 'string' ? parsed.generated_at : '';
  const ms = generatedAt ? Date.parse(generatedAt) : NaN;
  return {
    commit: recorded || baseline.commit || '',
    generatedAt: Number.isFinite(ms) ? generatedAt : '',
    ageDays: Number.isFinite(ms) ? Math.floor((now - ms) / 86400000) : undefined,
  };
}

// parseBaselineRequirement reads require-baseline like execute: only true or false, empty false.
function parseBaselineRequirement(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === '' || v === 'false') return false;
  if (v === 'true') return true;
  throw new Error(`require-baseline must be true or false, not ${JSON.stringify(value)}`);
}

// parseStatusBadge reads status-badge: only true or false, empty false (no outside image).
function parseStatusBadge(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === '' || v === 'false') return false;
  if (v === 'true') return true;
  throw new Error(`status-badge must be true or false, not ${JSON.stringify(value)}`);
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

// Every input the Action reads, for the debug log.
const INPUT_NAMES = ['github-token', 'baseline-path', 'new-path', 'fixture-path', 'rpc-url', 'binary-path', 'binary-version', 'execute', 'history-branch', 'working-directory', 'save-on', 'baseline-branches', 'baseline-release', 'override-label', 'comment', 'regression-label', 'issue-on-regression', 'check-name', 'status-badge', 'require-baseline'];

// finish closes the log's groups and adds the timing table, so the result is the last line and
// is outside every group.
async function finish(phases: Phases): Promise<void> {
  phases.end();
  const table = phases.table();
  if (table) await writeSummary(table);
}

export async function run(): Promise<void> {
  const phases = new Phases();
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
    const requireBaseline = parseBaselineRequirement(core.getInput('require-baseline'));
    const badge = parseStatusBadge(core.getInput('status-badge'));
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
    debugInputs(INPUT_NAMES);
    const pr = github.context.payload.pull_request;
    core.debug(`event ${github.context.eventName || '(none)'} on ${github.context.ref || '(no ref)'} at ${github.context.sha || '(no sha)'}${pr ? `, pull request #${pr.number} with base ${pr.base?.sha ?? '(unknown)'}` : `, previous commit ${github.context.payload.before || '(unknown)'}`}`);

    if (postComment) {
      if (!reportPath) {
        throw new Error('post-comment needs report-path');
      }
      const text = fs.readFileSync(reportPath, 'utf8');
      const prNumber = await resolveWorkflowRunPr(token, core.getInput('pr-number'));
      // Never trust comments or a heading coming from the artifact: strip any HTML comments and
      // add our own marker and heading for this comment id.
      const withoutComments = text.replace(/<!--[\s\S]*?-->/g, '');
      // The status line (#151) comes before the heading, so the first heading line is removed wherever it is.
      const cleaned = withoutComments.replace(/^[ \t]*### 📊 Soroban Resource Budget Report(?:: [A-Za-z0-9._-]+)?[ \t]*\n?/m, '').trim();
      if (!cleaned) {
        throw new Error(`report file ${reportPath} has no report text`);
      }
      const limited = cleaned.length > 65000 ? `${cleaned.slice(0, 65000)}\n\n…truncated` : cleaned;
      const report = `${commentMarker(commentId)}\n${commentHeading(commentId)}\n\n${limited}`;
      await upsertReportComment(token, report, commentId, prNumber);
      core.info(`Posted report from ${reportPath} to pull request #${prNumber}.`);
      return;
    }

    phases.start('Download core');
    // Default binary-version comes from action.yml (0.2.8, the tested core).
    // Download binary if version is specified
    const useRelease = Boolean(binaryVersion && !binaryPath);
    if (useRelease) {
      core.info(`Downloading core ${binaryVersion}, because binary-version is set and binary-path is not.`);
      binaryPath = await downloadCore(binaryVersion, { verifyAttestation: verifyAttestationEnabled, githubToken: token });
    } else if (!binaryPath) {
      binaryPath = './budget-core';
      core.info('Using ./budget-core, because neither binary-path nor binary-version is set.');
    } else {
      core.info(`Using ${binaryPath} from binary-path${binaryVersion ? ', which wins over binary-version' : ''}.`);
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
    core.info(`Core version: ${coreVersion}`);

    phases.start('Baseline');
    // Only in `always` mode is the comment certain to be rewritten by this run; in the other modes
    // the note could stay on a comment this run leaves alone.
    if (github.context.payload.pull_request && commentMode === 'always') {
      await markCommentInProgress(token, { commitSha: github.context.sha, coreVersion }, commentId);
    }

    const baseline = await resolveBaseline(baselinePath, token, releaseBaseline);
    // Show the baseline's commit and age in the report (issue #117), and tell later steps the same
    // (#113). An empty baseline has neither, so the line is left out.
    const facts = baselineFacts(baseline);
    core.setOutput('baseline-source', baseline.source);
    core.setOutput('baseline-commit', facts.commit);
    core.setOutput('baseline-generated-at', facts.generatedAt);
    core.setOutput('baseline-age-days', facts.ageDays === undefined ? '' : String(facts.ageDays));
    if (isRealBaseline(baseline.source)) {
      const commit = facts.commit ? facts.commit.replace(/[`*_[\]]/g, '\\$&') : 'unknown';
      const ageText = facts.ageDays === undefined ? 'unknown' : `${facts.ageDays} day${facts.ageDays === 1 ? '' : 's'}`;
      let line = `Baseline commit: \`${commit}\`, age: ${ageText}.`;
      if (facts.ageDays !== undefined && facts.ageDays > 7) {
        line += ' Hint: run the workflow on default-branch pushes to refresh the baseline.';
      }
      baseline.note = baseline.note ? `${baseline.note}\n\n${line}` : line;
    }
    core.info(`Baseline: ${baseline.source}${facts.commit ? ` (commit ${facts.commit.substring(0, 7)})` : ''}, at ${baseline.path}.`);

    phases.start('Measurement');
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
      setSnapshotOutputs();
      const detail = errorOutput.trim() || 'no error output';
      phases.start('Report');
      // The same note as the comment, never core's stderr: it can contain the RPC URL.
      const details: CommentDetails = { commitSha: github.context.sha, coreVersion };
      const failedReport = failedRunComment(exitCode, details, commentId, badge);
      await writeSummary(failedReport);
      writeReportFile(reportPath, failedReport);
      try {
        await upsertReportComment(token, failedReport, commentId);
      } catch (e) {
        core.warning(`Could not update the PR comment: ${e}`);
      }
      await finish(phases);
      core.setFailed(`${statusText('run-failed')} soroban-budget-core failed with exit code ${exitCode}: ${detail}`);
      return;
    }
    // Set before anything else can fail, so a later step gets the snapshot even when commenting or
    // saving fails below; core has finished writing it.
    setSnapshotOutputs(snapshotPath);
    if (errorOutput.trim()) {
      core.info(errorOutput.trim());
    }

    core.info(`Core exited with ${exitCode}.`);

    phases.start('Report');
    const hasRegression = exitCode === 1;
    // With execute, exit 1 can also mean a call failed on the network; the report says which.
    const status = runStatus(exitCode, execute);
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
      const report = `${commentMarker(commentId)}\n${statusHeader(status, badge, commentHeading(commentId))}\n\n${note}${output}${overrideNote}${historyBlock}\n\n${commentFooter(details)}`;

      // The job summary shows the report on every run, including where a comment cannot be posted.
      await writeSummary(report);
      writeReportFile(reportPath, report);

    // Optional Checks API report (#133).
    if (checkName && token) {
      const sha = github.context.payload.pull_request?.head?.sha ?? github.context.sha;
      const hasBaseline = isRealBaseline(baseline.source);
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
        shouldComment = await reportChanged(token, report, commentId);
      }
      if (shouldComment) {
        try {
          await upsertReportComment(token, report, commentId);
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
          core.warning(`Could not open regression issue: ${e}`);
        }
      }
      phases.start('Saving');
      const isMergeGroup = github.context.eventName === 'merge_group' || Boolean(github.context.payload.merge_group);
      if (!isMergeGroup && shouldSaveBaseline(saveOn, baselineBranchList)) {
        core.info(`Saving ${snapshotPath} as the baseline, because event ${github.context.eventName || 'push'} on ${(github.context.ref || '').replace('refs/heads/', '')} is in save-on and baseline-branches.`);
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
            core.warning(`Could not add the snapshot to ${HISTORY_FILE} on ${historyBranch}: ${e}`);
          }
        }
      }
    }

    const regressionFailed = hasRegression && !acceptedOverride;
    core.setOutput('regression_detected', regressionFailed.toString());
    await finish(phases);

    // require-baseline (#113): a protected branch must not pass without a real comparison. The
    // report is already posted, so it says why.
    if (requireBaseline && !isRealBaseline(baseline.source)) {
      core.setFailed(`require-baseline is true, but there was no baseline to compare against (baseline-source ${baseline.source}). Run the workflow on the default branch to save one, or commit ${baselinePath}.`);
      return;
    }

    if (regressionFailed) {
      core.setFailed(`${statusText(status)} See the report in the PR comment or the job summary.`);
    } else if (hasRegression) {
      core.info(`${statusText(status)} Accepted with the label ${overrideLabel}.`);
    } else {
      core.info(statusText(status));
    }

  } catch (error) {
    // A step that fails in the middle of a phase still closes its group, so the error is the last
    // line and is not hidden inside a collapsed group.
    await finish(phases);
    // Anything thrown must fail the step; a non-Error value would otherwise end the run green.
    core.setFailed(error instanceof Error ? error.message : String(error));
  }
}
