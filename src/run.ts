import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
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

// parseFailOnRegression reads the fail-on-regression input (default true). Anything but true or
// false fails the run, so a typo cannot silently disable gating.
export function parseFailOnRegression(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === '' || v === 'default' || v === 'true') {
    return true;
  }
  if (v === 'false') {
    return false;
  }
  throw new Error(`fail-on-regression must be true or false, not ${JSON.stringify(value)}`);
}

// writeReportFile writes the Markdown report as UTF-8 with a single trailing newline and returns
// the resolved path. When customPath is omitted, a unique file in RUNNER_TEMP (or os.tmpdir()) is used.
export function writeReportFile(content: string, customPath?: string): string {
  let target: string;
  if (customPath && customPath.trim() && customPath.trim() !== 'default') {
    const trimmed = customPath.trim();
    if (trimmed.includes('\0')) {
      throw new Error('report-path must not contain null bytes');
    }
    const cwd = process.cwd();
    target = path.resolve(cwd, trimmed);
    if (!path.isAbsolute(trimmed)) {
      const rel = path.relative(cwd, target);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`report-path must not escape the working directory: ${trimmed}`);
      }
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
  } else {
    const tempDir = process.env.RUNNER_TEMP || os.tmpdir();
    fs.mkdirSync(tempDir, { recursive: true });
    const unique = `${Date.now()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    target = path.join(tempDir, `budgetgate-report-${unique}.md`);
  }
  fs.writeFileSync(target, `${content.trimEnd()}\n`, 'utf8');
  return target;
}

const MAX_COMMENT_LENGTH = 65536;

// resolveCommentText loads custom header/footer text from either inline Markdown or a repo file
// (reading from the base commit on pull requests so a PR cannot alter its own message).
export async function resolveCommentText(raw: string): Promise<string> {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'default') {
    return '';
  }
  let text = trimmed;
  if (!trimmed.includes('\n') && !trimmed.includes('\r')) {
    const baseSha: string | undefined = github.context.payload.pull_request?.base?.sha;
    if (baseSha) {
      let out = '';
      const code = await exec.exec('git', ['show', `${baseSha}:${trimmed}`], {
        ignoreReturnCode: true,
        silent: true,
        listeners: { stdout: (d: Buffer) => { out += d.toString(); } },
      });
      if (code === 0) {
        text = out;
      }
    } else if (fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
      text = fs.readFileSync(trimmed, 'utf8');
    }
  }
  // Strip COMMENT_MARKER so user-provided text cannot interfere with comment matching.
  return text.split(COMMENT_MARKER).join('').trim();
}

export function applyCommentPlaceholders(
  text: string,
  vars: { result: 'passing' | 'regression' | 'failed'; commit: string; run_url: string },
): string {
  if (!text) {
    return '';
  }
  return text.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (match, key: string) => {
    if (key === 'result' || key === 'commit' || key === 'run_url') {
      return vars[key];
    }
    core.warning(`Unknown comment placeholder: ${match}`);
    return match;
  });
}

export function wrapReportWithCustomText(report: string, header: string, footer: string): string {
  if (!header && !footer) {
    return report;
  }
  const hasMarker = report.startsWith(COMMENT_MARKER);
  const coreReport = hasMarker ? report.slice(COMMENT_MARKER.length).replace(/^\n+/, '') : report;
  const markerPrefix = hasMarker ? `${COMMENT_MARKER}\n` : '';
  const assemble = (h: string, f: string): string => {
    const parts = [h, coreReport, f].filter(Boolean);
    return `${markerPrefix}${parts.join('\n\n')}`;
  };
  let full = assemble(header, footer);
  if (full.length <= MAX_COMMENT_LENGTH) {
    return full;
  }
  // Give the report priority over custom header/footer when approaching GitHub's comment limit.
  const budget = Math.max(0, MAX_COMMENT_LENGTH - markerPrefix.length - coreReport.length - 4);
  const half = Math.floor(budget / 2);
  const trimmedHeader = header.length > half ? header.slice(0, half) : header;
  const remaining = Math.max(0, budget - trimmedHeader.length);
  const trimmedFooter = footer.length > remaining ? footer.slice(0, remaining) : footer;
  full = assemble(trimmedHeader, trimmedFooter);
  return full.length > MAX_COMMENT_LENGTH ? full.slice(0, MAX_COMMENT_LENGTH) : full;
}

export function isForkPullRequest(): boolean {
  const pr = github.context.payload.pull_request;
  if (!pr) {
    return false;
  }
  const headFull = pr.head?.repo?.full_name;
  const baseFull = pr.base?.repo?.full_name;
  return Boolean(pr.head?.repo?.fork || (headFull && baseFull && headFull !== baseFull));
}

function isPermissionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const status = (err as { status?: number } | null)?.status;
  return status === 403 || /403|Resource not accessible by integration|insufficient.*permission/i.test(msg);
}

export function formatCommentPermissionWarning(err: unknown, action: 'post' | 'update' = 'post'): string {
  const prefix = action === 'update'
    ? 'Could not update the PR comment'
    : 'Could not post the report as a PR comment';
  if (!isPermissionError(err)) {
    return `${prefix}: ${err}`;
  }
  return [
    `${prefix} due to missing permissions (HTTP 403).`,
    'Add the following to your workflow job:',
    'permissions:',
    '  pull-requests: write',
    'If your organization or repository restricts GITHUB_TOKEN to read-only by default, update Settings -> Actions -> General -> Workflow permissions (or ensure your custom github-token has pull-requests: write).',
  ].join('\n');
}

export function formatHistoryPermissionWarning(err: unknown, historyBranch: string): string {
  if (!isPermissionError(err)) {
    return `Could not add the snapshot to ${HISTORY_FILE} on ${historyBranch}: ${err}`;
  }
  return [
    `Could not add the snapshot to ${HISTORY_FILE} on ${historyBranch} due to missing permissions (HTTP 403).`,
    'Add the following to your workflow job:',
    'permissions:',
    '  contents: write',
  ].join('\n');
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
    const customReportPath = core.getInput('report-path');
    const rawCommentHeader = core.getInput('comment-header');
    const rawCommentFooter = core.getInput('comment-footer');
    const rawCommentHeaderOnFailure = core.getInput('comment-header-on-failure');
    const rawCommentFooterOnFailure = core.getInput('comment-footer-on-failure');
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
      const runUrl = `${github.context.serverUrl}/${github.context.repo.owner}/${github.context.repo.repo}/actions/runs/${github.context.runId}`;
      const headerRaw = await resolveCommentText(rawCommentHeaderOnFailure || rawCommentHeader);
      const footerRaw = await resolveCommentText(rawCommentFooterOnFailure || rawCommentFooter);
      const header = applyCommentPlaceholders(headerRaw, { result: 'failed', commit: github.context.sha, run_url: runUrl });
      const footer = applyCommentPlaceholders(footerRaw, { result: 'failed', commit: github.context.sha, run_url: runUrl });
      const failedReport = wrapReportWithCustomText(failedRunComment(exitCode, details), header, footer);
      const reportFilePath = writeReportFile(failedReport, customReportPath);
      core.setOutput('report-path', reportFilePath);
      await writeSummary(failedReport);
      if (github.context.payload.pull_request) {
        if (isForkPullRequest()) {
          core.info('Pull request is from a fork (read-only GITHUB_TOKEN). Skipping PR comment; the report is available in the job summary.');
        } else {
          try {
            await upsertReportComment(token, failedReport);
          } catch (e) {
            core.warning(formatCommentPermissionWarning(e, 'update'));
          }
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
    const warnOnlyNote = hasRegression && !acceptedOverride && !failOnRegression
      ? '> ⚠️ **Warn-only mode** (`fail-on-regression: false`): this regression does not block the merge.\n\n'
      : '';
    const baseReport = `${COMMENT_MARKER}\n### 📊 Soroban Resource Budget Report\n\n![BudgetGate Status](${badgeUrl})\n\n${warnOnlyNote}${note}${output}${overrideNote}${historyBlock}\n\n${commentFooter(details)}`;
    const runUrl = `${github.context.serverUrl}/${github.context.repo.owner}/${github.context.repo.repo}/actions/runs/${github.context.runId}`;
    const resultLabel: 'passing' | 'regression' = hasRegression && !acceptedOverride ? 'regression' : 'passing';
    const headerRaw = await resolveCommentText(resultLabel === 'regression' && rawCommentHeaderOnFailure ? rawCommentHeaderOnFailure : rawCommentHeader);
    const footerRaw = await resolveCommentText(resultLabel === 'regression' && rawCommentFooterOnFailure ? rawCommentFooterOnFailure : rawCommentFooter);
    const header = applyCommentPlaceholders(headerRaw, { result: resultLabel, commit: github.context.sha, run_url: runUrl });
    const footer = applyCommentPlaceholders(footerRaw, { result: resultLabel, commit: github.context.sha, run_url: runUrl });
    const report = wrapReportWithCustomText(baseReport, header, footer);

    const reportFilePath = writeReportFile(report, customReportPath);
    core.setOutput('report-path', reportFilePath);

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
        if (isForkPullRequest()) {
          core.info('Pull request is from a fork (read-only GITHUB_TOKEN). Skipping PR comment; the report is available in the job summary.');
        } else {
          try {
            await upsertReportComment(token, report);
          } catch (e) {
            core.warning(formatCommentPermissionWarning(e));
          }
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
      if (shouldSaveBaseline(saveOn, baselineBranchList)) {
        await saveBaseline(snapshotPath);
        if (historyBranch && isDefaultBranchPush()) {
          try {
            await appendToHistory(token, historyBranch, snapshotPath);
          } catch (e) {
            core.warning(formatHistoryPermissionWarning(e, historyBranch));
          }
        }
      }
    }

    const regressionFailed = hasRegression && !acceptedOverride;
    core.setOutput('regression_detected', regressionFailed.toString());

    if (regressionFailed) {
      const msg = execute
        ? 'Resource cost regression detected, or a call failed when executed. Check the report for details.'
        : 'Resource cost regression detected! Check the PR comment for details.';
      if (failOnRegression) {
        core.setFailed(msg);
      } else {
        core.warning(msg);
      }
    }

  } catch (error) {
    // Anything thrown must fail the step; a non-Error value would otherwise end the run green.
    core.setFailed(error instanceof Error ? error.message : String(error));
  }
}
