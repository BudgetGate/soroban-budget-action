import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { Baseline, cleanupBaselineCache, isRealBaseline, measurementScope, parseBaselineCacheKeep, resolveBaseline, saveBaseline } from './baseline';
import { boundCommentBody, CommentDetails, commentFooter, commentHeading, commentMarker, failedRunComment, markCommentInProgress, ownCommentMatcher, parsePrHistory, renderPrHistory, reportChanged, skippedRunComment, updateExistingSkippedComment, upsertReportComment, validateCommentId } from './comment';
import { formatMessage, resolveLanguage } from './i18n';
import { rejectPullRequestFile, trackedPath } from './committed-files';
import { coreArgs, THRESHOLD_INPUTS } from './core-args';
import { downloadCore } from './core-binary';
import { appendToHistory, canWriteHistory, HISTORY_FILE, parseHistoryLimit, recordHistoryTag, validateHistoryFile } from './history';
import { checkSnapshotFile, countFunctions, FEWER_FUNCTIONS_SHARE } from './snapshot';
import { functionChangesNote } from './function-changes';
import { reportDir, writeReportFile as writeReportOutput } from './report-file';
import { loadText, noMentions, renderText, RunResult, withText } from './comment-text';
import { dependabotRun, Feature, forkPullRequest, requiredPermissions, warnPermission } from './permissions';
import { staleFixtureNote } from './stale-fixture';
import { writeBenchmark } from './benchmark';
import { parsePartName, runCombine, writePart } from './combine';
import { debugInputs, Phases } from './phases';
import { setSnapshotOutputs } from './snapshot-output';
import { runStatus, RunStatus, statusHeader, statusText } from './status';
import { commitStatusDescription, commitStatusState, writeCommitStatus } from './commit-status';
import { redactSecrets, secretValues } from './redact';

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

// tagPush returns the tag a push event is for (#205): its name, the commit it points to (or
// pointed to, when deleted) and whether the event deleted it. undefined for any other event.
function tagPush(): { name: string; commit: string; deleted: boolean } | undefined {
  if ((github.context.eventName || 'push') !== 'push') return undefined;
  const ref = github.context.ref || '';
  if (!ref.startsWith('refs/tags/')) return undefined;
  const payload = github.context.payload as { deleted?: unknown; before?: unknown; after?: unknown };
  const deleted = payload.deleted === true;
  const before = typeof payload.before === 'string' ? payload.before : '';
  const after = typeof payload.after === 'string' ? payload.after : '';
  const commit = deleted ? before : after || github.context.sha || '';
  return { name: ref.slice('refs/tags/'.length), commit, deleted };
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
  return parseBooleanInput('execute', value);
}

// parseBooleanInput reads a true/false input; empty is false and anything else fails the run.
export function parseBooleanInput(name: string, value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === '' || v === 'false') {
    return false;
  }
  if (v === 'true') {
    return true;
  }
  throw new Error(`${name} must be true or false, not ${JSON.stringify(value)}`);
}

// thresholdNote is the line above the report that lists the thresholds the workflow set, so a
// reviewer can see why a change passed or failed. Empty when none was set.
export function thresholdNote(thresholds: Array<[string, string]>, failOnCapWarning: boolean): string {
  const set = thresholds.map(([name, value]) => `\`${name}: ${value.replace(/`/g, "'")}\``);
  if (failOnCapWarning) set.push('`fail-on-cap-warning: true`');
  return set.length ? `> **Thresholds set in this workflow:** ${set.join(', ')}. Other thresholds use core's defaults.` : '';
}


// A core release version: 0.2.8, or one with a pre-release suffix such as 0.3.0-rc.1.
const CORE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

export interface InputsToValidate {
  binaryVersion: string;
  binaryPath: string;
  fixturePath: string;
  newPath: string;
  rpcUrl: string;
  baselinePath: string;
}

// validateInputs catches the common input mistakes before anything is downloaded, restored or run
// (#68). A mistake that would only fail later, with a less clear message, throws; one that is
// ignored anyway warns. Only binary-version and the paths are echoed: never the token, and never
// rpc-url, which can carry an API key. Core's exit code still decides pass and regression.
export function validateInputs(inputs: InputsToValidate): void {
  const { binaryVersion, binaryPath, fixturePath, newPath, rpcUrl, baselinePath } = inputs;
  if (binaryPath && binaryVersion) {
    core.info(`binary-path is set, so it is used and binary-version ${binaryVersion} is not downloaded.`);
  } else if (binaryVersion && binaryVersion !== 'latest' && !CORE_VERSION.test(binaryVersion)) {
    const hint = /^v[0-9]/.test(binaryVersion) ? ` Leave out the leading v: ${binaryVersion.substring(1)}.` : '';
    throw new Error(`binary-version must be a core release version such as 0.2.8, or latest, not ${JSON.stringify(binaryVersion)}.${hint}`);
  }
  if (rpcUrl && !fixturePath) {
    core.warning('rpc-url is set but fixture-path is not, so it is ignored: core only calls the RPC to measure a fixture.');
  }
  if (fs.existsSync(baselinePath) && !fs.statSync(baselinePath).isFile()) {
    core.warning(`baseline-path ${baselinePath} is not a file, so it is not used as the baseline; the cached baseline is used instead.`);
  }
  if (fixturePath) {
    if (!isFile(fixturePath)) {
      throw new Error(`fixture-path ${fixturePath} is not a file${fs.existsSync(fixturePath) ? '' : ' (it does not exist)'}. Write the fixture in an earlier step, or fix the path (relative to ${process.cwd()}).`);
    }
  } else if (!isFile(newPath || 'new.json')) {
    throw new Error(newPath
      ? `new-path ${newPath} does not exist. Write the snapshot in an earlier step, or set fixture-path to measure one.`
      : 'Neither fixture-path nor new-path is set, and new.json does not exist. Set fixture-path, or leave new-path unset and provide new.json.');
  }
}

function isFile(file: string): boolean {
  return fs.existsSync(file) && fs.statSync(file).isFile();
}

// parseFailOnRegression reads fail-on-regression strictly, like execute: true (the default when
// empty) or false. A typo must not quietly stop the check from blocking a merge.
export function parseFailOnRegression(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === '' || v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(`fail-on-regression must be true or false, not ${JSON.stringify(value)}`);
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

// Every input the Action reads, for the debug log (#148). A test keeps it equal to action.yml's.
export const INPUT_NAMES = [
  'github-token', 'baseline-path', 'new-path', 'fixture-path', 'rpc-url', 'binary-path', 'binary-version', 'execute',
  'fail-on-regression', 'stale-fixture-note', 'benchmark-path', 'part-name', 'combine-parts', 'expected-parts', 'report-dir',
  'comment-header', 'comment-header-file', 'comment-footer', 'comment-footer-file', 'history-branch', 'history-file',
  'history-limit', 'comment-id', 'post-comment', 'report-path', 'pr-number', 'badge', 'trend-chart', 'verify-attestation',
  'working-directory', 'save-on', 'baseline-branches', 'baseline-release', 'override-label', 'comment', 'regression-label',
  'issue-on-regression', 'check-name', 'status-badge', 'require-baseline', 'allow-unsafe-event', 'skip', 'language',
  'max-delta-pct', 'cap-warning-pct', 'fail-on-cap-warning', 'max-cpu-increase', 'max-read-bytes-increase',
  'max-write-bytes-increase', 'max-read-entries-increase', 'max-write-entries-increase', 'annotations', 'collapse-report',
  'baseline-cache-keep', 'status-context',
] as const;

// finish closes the log's groups and adds the timing table, so the result is the last line and
// is outside every group. Every way out of a run that measured calls it.
async function finish(phases: Phases): Promise<void> {
  phases.end();
  const table = phases.table();
  if (table) await writeSummary(table);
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

// sanitizeAnnotationText strips control characters and newlines so external text or file names
// cannot inject extra workflow commands or forge lines in an annotation.
export function sanitizeAnnotationText(value: string): string {
  return value.replace(/[\r\n\0]+/g, ' ').trim();
}

export const COLLAPSE_LINE_THRESHOLD = 30;

// splitCoreOutput separates core's Markdown table(s) from trailing notes (network mismatch,
// network cap info, execution failure explanation) so notes are never hidden inside <details>.
export function splitCoreOutput(output: string): { foldable: string; visibleNotes: string } {
  if (!output) {
    return { foldable: '', visibleNotes: '' };
  }
  const lines = output.split('\n');
  const foldableLines: string[] = [];
  const noteLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') {
      // Blank lines between table sections stay with foldable if we have not collected notes yet;
      // otherwise we normalize spacing when joining.
      continue;
    }
    if (trimmed.startsWith('|')) {
      foldableLines.push(line);
    } else if (trimmed.startsWith('Executed on ') && trimmed.endsWith(':')) {
      // Keep the execution table heading right above its table inside the fold unless a call failed;
      // any trailing failure explanation or network note stays visible above the fold.
      foldableLines.push('', line, '');
    } else {
      noteLines.push(line);
    }
  }

  // If any execution row shows a failed call, keep the execution section visible above the fold too.
  const hasFailedExecRow = foldableLines.some((l) => l.includes('❌ FAILED:'));
  if (hasFailedExecRow) {
    const execIdx = foldableLines.findIndex((l) => l.trim().startsWith('Executed on '));
    if (execIdx !== -1) {
      const start = execIdx > 0 && foldableLines[execIdx - 1] === '' ? execIdx - 1 : execIdx;
      const execLines = foldableLines.splice(start).filter((l, idx, arr) => !(idx === 0 && l === '') && !(idx === arr.length - 1 && l === ''));
      noteLines.push(...execLines);
    }
  }

  return {
    foldable: foldableLines.join('\n').trim(),
    visibleNotes: noteLines.join('\n\n').trim(),
  };
}

// countComparedFunctions returns the number of distinct functions compared across the baseline and
// the measured snapshot, or null when neither snapshot could be read as a function list.
export function countComparedFunctions(baselinePath: string, snapshotPath: string): number | null {
  const names = new Set<string>();
  let anyValid = false;
  for (const p of [baselinePath, snapshotPath]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as { functions?: Array<{ name?: unknown }> };
      if (Array.isArray(parsed.functions)) {
        anyValid = true;
        for (const fn of parsed.functions) {
          if (fn && typeof fn.name === 'string' && fn.name) {
            names.add(fn.name);
          }
        }
      }
    } catch {
      // Ignore unreadable or non-JSON files; core already validated them if it exited 0 or 1.
    }
  }
  if (anyValid && names.size > 0) {
    return names.size;
  }
  const snapCount = countFunctions(snapshotPath);
  const baseCount = countFunctions(baselinePath);
  if (snapCount !== undefined || baseCount !== undefined) {
    return Math.max(snapCount ?? 0, baseCount ?? 0);
  }
  return null;
}

// formatFoldSummary builds the status line shown above a folded report, stating only what the
// Action knows for certain from snapshots and core's exit code.
export function formatFoldSummary(opts: {
  comparedCount: number | null;
  hasRegression: boolean;
  acceptedOverride: boolean;
  execute: boolean;
}): string {
  const { comparedCount, hasRegression, acceptedOverride, execute } = opts;
  const countPart = comparedCount === null
    ? 'Comparison complete'
    : `${comparedCount} function${comparedCount === 1 ? '' : 's'} compared`;
  let outcomePart: string;
  if (!hasRegression) {
    outcomePart = execute ? 'no regression and all executed calls succeeded' : 'no regression detected';
  } else if (acceptedOverride) {
    outcomePart = 'regression accepted via override label';
  } else if (execute) {
    outcomePart = 'regression or failed execution detected';
  } else {
    outcomePart = 'regression detected';
  }
  return `**${countPart}** — ${outcomePart}.`;
}

const SECURITY_DOCS_URL = 'https://github.com/BudgetGate/soroban-budget-action#security';

// checkUnsafeEvent warns on pull_request_target and workflow_run because those events run with
// write tokens and secrets. execute: true fails unless allow-unsafe-event is true.
export async function checkUnsafeEvent(execute: boolean, allowUnsafeEvent: boolean): Promise<void> {
  const eventName = github.context.eventName;
  if (eventName !== 'pull_request_target' && eventName !== 'workflow_run') {
    return;
  }
  if (allowUnsafeEvent) {
    core.info(`Running on ${eventName} with allow-unsafe-event=true; skipping unsafe-event warning.`);
    return;
  }

  let checkoutNote = '';
  if (eventName === 'pull_request_target') {
    const prHeadSha: string | undefined = github.context.payload.pull_request?.head?.sha;
    const prBaseSha: string | undefined = github.context.payload.pull_request?.base?.sha;
    try {
      const res = await exec.getExecOutput('git', ['rev-parse', 'HEAD'], { silent: true, ignoreReturnCode: true });
      const headSha = res.stdout.trim();
      if (res.exitCode === 0 && headSha) {
        if (prHeadSha && headSha === prHeadSha) {
          checkoutNote = ` The checked-out commit (${headSha.slice(0, 7)}) is the pull request's head commit, not the base.`;
        } else if (prBaseSha && headSha === prBaseSha) {
          checkoutNote = ` The checked-out commit (${headSha.slice(0, 7)}) is the base commit, though earlier steps may have run untrusted code.`;
        }
      }
    } catch {
      // git may not be available; still emit the event warning.
    }
  }

  const message =
    `Running on ${eventName} exposes a write token and secrets to code from the pull request.${checkoutNote} ` +
    `Use the \`pull_request\` event instead (or keep \`${eventName}\` strictly for commenting on uploaded artifacts without checking out PR code). ` +
    `See ${SECURITY_DOCS_URL}. Set \`allow-unsafe-event: true\` to confirm this setup is safe and silence this warning.`;

  core.warning(message);
  await writeSummary(`> [!WARNING]\n> ${message}\n\n`);

  if (execute) {
    throw new Error(
      `execute: true is blocked on ${eventName} because secrets (such as BUDGET_GATE_SECRET_KEY) could be exposed to untrusted code. ` +
      `Use \`pull_request\`, or set \`allow-unsafe-event: true\` to confirm.`
    );
  }
}

export async function run(): Promise<void> {
  const phases = new Phases();
  // Set once part-name is read, so a run that stops later still leaves a failed part (#212).
  let partName = '';
  // Default to false so any early failure leaves regression_detected defined.
  core.setOutput('regression_detected', 'false');
  // Secrets are filled in once rpc-url is read; catch may run before that.
  let secrets: string[] = [];
  let statusReporter: ((status: RunStatus, functionsMeasured?: number) => Promise<void>) | undefined;
  let statusDisabled = false;
  const rawAnnotations = core.getInput('annotations');
  // action.yml gives 'true' as the default, so an empty value only comes from a caller that skips
  // the defaults (such as the unit tests) and means off.
  const annotationsEnabled = isTruthy(rawAnnotations);
  // failRun fails the step. core.setFailed is exit code 1 plus an error annotation without a file
  // or title. With annotations on (#114), the Action writes that one annotation itself instead:
  // a short text with a title, on the fixture file when the pull request really contains it, and
  // never core's stderr. The full message still goes to the log. So a run has at most one
  // annotation. With annotations off, it is core.setFailed as before.
  const failRun = async (message: string, annotation: string, title: string, candidateFile?: string): Promise<void> => {
    if (!annotationsEnabled) {
      core.setFailed(message);
      return;
    }
    const safeMessage = sanitizeAnnotationText(annotation);
    const safeTitle = sanitizeAnnotationText(title);
    let annotationFile: string | undefined;
    if (candidateFile && fs.existsSync(candidateFile)) {
      const tracked = await trackedPath(candidateFile);
      if (tracked) {
        annotationFile = sanitizeAnnotationText(tracked);
      }
    }
    core.info(message);
    process.exitCode = 1;
    core.error(safeMessage, annotationFile ? { title: safeTitle, file: annotationFile } : { title: safeTitle });
  };

  try {
    const token = core.getInput('github-token');
    // The combining job of several parts runs no core: it only writes the one comment and summary.
    const combineDir = core.getInput('combine-parts').trim();
    if (combineDir) {
      await runCombine(token, combineDir, core.getInput('expected-parts'));
      return;
    }
    partName = parsePartName(core.getInput('part-name'));
    const baselinePath = core.getInput('baseline-path') || 'baseline.json';
    const newPath = core.getInput('new-path');
    const fixturePath = core.getInput('fixture-path');
    const rpcUrl = core.getInput('rpc-url');
    // Provider URLs often embed an API key, and the runner logs core's command line. Masking it
    // covers a URL that did not come straight from a secret (a variable, or one built from parts).
    if (rpcUrl) {
      core.setSecret(rpcUrl);
    }
    const signingKey = process.env.BUDGET_GATE_SECRET_KEY;
    if (signingKey) {
      core.setSecret(signingKey);
    }
    secrets = secretValues(rpcUrl);
    let binaryPath = core.getInput('binary-path');
    let binaryVersion = core.getInput('binary-version');
    const historyBranch = core.getInput('history-branch');
    const historyFile = validateHistoryFile(core.getInput('history-file') || HISTORY_FILE);
    const historyLimit = parseHistoryLimit(core.getInput('history-limit'));
    const cacheKeep = parseBaselineCacheKeep(core.getInput('baseline-cache-keep'));
    const statusContext = core.getInput('status-context').trim();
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
    const rawCollapse = core.getInput('collapse-report');
    const collapseMode = rawCollapse && rawCollapse !== 'default' ? rawCollapse : 'auto';
    if (!['auto', 'always', 'never'].includes(collapseMode)) {
      throw new Error(`collapse-report must be auto, always or never, not ${JSON.stringify(rawCollapse)}`);
    }
    const checkName = core.getInput('check-name');
    const execute = parseExecute(core.getInput('execute'));
    const requireBaseline = parseBooleanInput('require-baseline', core.getInput('require-baseline'));
    const badge = parseBooleanInput('status-badge', core.getInput('status-badge'));
    const benchmarkPath = core.getInput('benchmark-path').trim();
    const staleFixtureCheck = core.getInput('stale-fixture-note').trim().toLowerCase() !== 'false';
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
    if (cacheKeep) features.push('cache');
    if (statusContext) features.push('status');
    core.info(`The features that are on need these token permissions: ${requiredPermissions(features).join(', ')}.`);
    const fork = forkPullRequest();
    if (fork) {
      core.info(`This pull request comes from ${fork}. GitHub gives its workflow a read-only token, so the Action does not try to comment, label or create a check run; the report is in the job summary.`);
    }
    if (!fork && dependabotRun()) {
      core.info('This is a Dependabot pull request. GitHub gives its workflow a read-only token by default, so posting the comment may fail; if it does, the warning says what to change. The report is in the job summary either way.');
    }
    const thresholds: Array<[string, string]> = [];
    for (const name of THRESHOLD_INPUTS) {
      const value = core.getInput(name).trim();
      if (value) thresholds.push([name, value]);
    }
    const failOnCapWarning = parseBooleanInput('fail-on-cap-warning', core.getInput('fail-on-cap-warning'));
    const allowUnsafeEvent = isTruthy(core.getInput('allow-unsafe-event'));
    const commentId = validateCommentId(core.getInput('comment-id'));
    const postComment = isTruthy(core.getInput('post-comment'));
    // post-comment only posts a report file from an artifact and runs no pull request code: that is
    // the documented workflow_run pattern (examples/post-fork-comment.yml), so it is not warned about.
    if (!postComment) {
      await checkUnsafeEvent(execute, allowUnsafeEvent);
    }
    const reportPath = core.getInput('report-path');
    const skip = isTruthy(core.getInput('skip'));
    const language = resolveLanguage(core.getInput('language'));
    statusReporter = async (status, functionsMeasured) => {
      if (!statusContext || !token || fork) return;
      const sha = github.context.payload.pull_request?.head?.sha ?? github.context.sha;
      try {
        await writeCommitStatus(token, statusContext, sha, commitStatusState(status), commitStatusDescription(status, functionsMeasured, language));
      } catch (e) {
        warnPermission(e, `write commit status ${statusContext}`, 'status', token, features);
      }
    };
    const workingDirectory = core.getInput('working-directory');
    if (workingDirectory) {
      const resolved = path.resolve(workingDirectory);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        throw new Error(`working-directory does not exist: ${resolved}`);
      }
      process.chdir(resolved);
      core.info(`Working directory: ${resolved}`);
    }
    debugInputs(INPUT_NAMES);
    const eventPr = github.context.payload.pull_request;
    core.debug(`event ${github.context.eventName || '(none)'} on ${github.context.ref || '(no ref)'} at ${github.context.sha || '(no sha)'}${eventPr ? `, pull request #${eventPr.number} with base ${eventPr.base?.sha ?? '(unknown)'}` : `, previous commit ${github.context.payload.before || '(unknown)'}`}`);
    if (execute && !fixturePath) {
      throw new Error('execute needs fixture-path: core only submits calls it measured from a fixture.');
    }
    validateInputs({ binaryVersion, binaryPath, fixturePath, newPath, rpcUrl, baselinePath });

    // A tag push notes the tag and its commit in the history file, outside the snapshots list
    // (#205). It runs before core so a tag on a commit that core does not measure is still
    // recorded. A failure is a warning, like every other history write.
    const tag = tagPush();
    if (tag && historyBranch && token) {
      try {
        await recordHistoryTag(token, historyBranch, tag, { historyFile, limit: historyLimit });
      } catch (e) {
        warnPermission(e, `${tag.deleted ? 'remove' : 'record'} tag ${tag.name} in ${historyFile} on ${historyBranch}`, 'history', token, features);
      }
    }

    if (skip) {
      statusDisabled = true;
      core.setOutput('result', 'skipped');
      core.setOutput('regression_detected', 'false');
      core.info('Skipping measurement (skip: true).');
      const sha = (github.context.sha || 'unknown').substring(0, 7);
      const summaryLine = formatMessage(language, 'skippedSummaryLine', { sha });
      const skippedComment = skippedRunComment({ commitSha: github.context.sha }, commentId, language, badge);
      await writeSummary(`${summaryLine}\n\n${skippedComment}`);
      writeReportFile(reportPath, skippedComment);
      if (github.context.payload.pull_request && token) {
        try {
          await updateExistingSkippedComment(token, skippedComment, commentId);
        } catch (e) {
          core.warning(`Could not update existing PR comment: ${e}`);
        }
      }
      return;
    }

    if (postComment) {
      statusDisabled = true;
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
      const report = `${commentMarker(commentId)}\n${commentHeading(commentId, language)}\n\n${limited}`;
      await upsertReportComment(token, report, commentId, prNumber);
      core.info(`Posted report from ${reportPath} to pull request #${prNumber}.`);
      return;
    }

    // Warn before measuring when the history write is bound to fail (#74). Only checked when the
    // history would be written, so the common case makes no extra API call.
    // The write is still tried: the probe is not verified for every token type, and the write's
    // own warning stays the safety net.
    if (historyBranch && token && isDefaultBranchPush()) {
      if ((await canWriteHistory(token)) === false) {
        core.warning(`history-branch is set to ${historyBranch}, but the token cannot write to this repository, so ${HISTORY_FILE} will not be updated. Grant it in the workflow: permissions: contents: write`);
      }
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
      core.info(`Using ${binaryPath} from binary-path.`);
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
    if (github.context.payload.pull_request && commentMode === 'always' && !fork && !partName) {
      await markCommentInProgress(token, { commitSha: github.context.sha, coreVersion }, commentId, language);
    }

    const scope = measurementScope(fixturePath, newPath);
    const baseline = await resolveBaseline(baselinePath, token, scope, releaseBaseline, language, { branch: historyBranch, file: historyFile });
    // Known for certain once the baseline is resolved, so it is set on every path from here (#110).
    core.setOutput('baseline_found', String(!baseline.empty));
    // Show the baseline's commit and age in the report (issue #117), and tell later steps the same
    // (#113). An empty baseline has neither, so the line is left out.
    const facts = baselineFacts(baseline);
    core.setOutput('baseline-source', baseline.source);
    core.setOutput('baseline-commit', facts.commit);
    core.setOutput('baseline-generated-at', facts.generatedAt);
    core.setOutput('baseline-age-days', facts.ageDays === undefined ? '' : String(facts.ageDays));
    if (isRealBaseline(baseline.source)) {
      const commit = facts.commit ? facts.commit.replace(/[`*_[\]]/g, '\\$&') : formatMessage(language, 'unknown');
      const ageText = facts.ageDays === undefined ? formatMessage(language, 'unknown') : formatMessage(language, facts.ageDays === 1 ? 'ageDay' : 'ageDays', { n: facts.ageDays });
      let line = formatMessage(language, 'baselineMetaLine', { commit, ageText });
      if (facts.ageDays !== undefined && facts.ageDays > 7) {
        line += formatMessage(language, 'baselineStaleHint');
      }
      baseline.note = baseline.note ? `${baseline.note}\n\n${line}` : line;
    }
    core.info(`Baseline: ${baseline.source}${facts.commit ? ` (commit ${facts.commit.substring(0, 7)})` : ''}, at ${baseline.path}.`);

    phases.start('Measurement');
    core.info(`Running Soroban Budget Guard Core against ${baseline.path}`);

    let output = '';
    let errorOutput = '';

    // Core writes emoji (🆕, ❌), and a chunk can end inside one. A decoder per stream keeps the
    // bytes of a split character until the rest arrives, where Buffer.toString() would write U+FFFD.
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const options: exec.ExecOptions = {};
    options.listeners = {
      stdout: (data: Buffer) => {
        output += stdoutDecoder.write(data);
      },
      stderr: (data: Buffer) => {
        errorOutput += stderrDecoder.write(data);
      }
    };

    options.ignoreReturnCode = true;

    // The snapshot core compares against the baseline; it becomes the next baseline on the default
    // branch. A fixture run writes it under .budgetgate/, named by the measurement, so two steps in
    // one job do not overwrite each other's (#65).
    const snapshotPath = fixturePath ? `.budgetgate/snapshot-${scope}.json` : newPath || 'new.json';
    if (fixturePath) {
      fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
      core.info(`Core writes the measured snapshot to ${snapshotPath}.`);
    }
    const args = coreArgs({ baselinePath: baseline.path, snapshotPath, fixturePath, rpcUrl, commitSha: github.context.sha, execute, thresholds, failOnCapWarning });

    const exitCode = await exec.exec(binaryPath, args, options);
    // Flush what the decoders still hold: bytes of a character core never finished.
    output = redactSecrets(output + stdoutDecoder.end(), secrets);
    errorOutput = redactSecrets(errorOutput + stderrDecoder.end(), secrets);

    // Core exits 0 when nothing regressed, 1 on a regression, and 2 when it could not compare
    // (bad input, RPC failure, ...). Only its exit code decides; the report text is not parsed.
    if (exitCode !== 0 && exitCode !== 1) {
      core.setOutput('result', 'error');
      core.setOutput('regression_detected', 'false');
      setSnapshotOutputs();
      const detail = errorOutput.trim() || 'no error output';
      phases.start('Report');
      // The same note as the comment, never core's stderr: it can contain the RPC URL.
      const details: CommentDetails = { commitSha: github.context.sha, coreVersion };
      const failedReport = teamText(failedRunComment(exitCode, details, commentId, language, badge), 'failed');
      await writeSummary(failedReport);
      writeReportFile(reportPath, failedReport);
      writeReportOutput(reportFolder, failedReport);
      if (partName) {
        // A part of a combined report: the combining job writes the comment (#212).
        writePart(partName, 'failed', failedReport);
      } else if (!fork) {
        try {
          await upsertReportComment(token, boundCommentBody(failedReport, ''), commentId);
        } catch (e) {
          warnPermission(e, 'update the PR comment', 'comment', token, features);
        }
      }
      // The result is the last line of the log, after every group is closed.
      await statusReporter?.('run-failed');
      await finish(phases);
      await failRun(`${statusText('run-failed', language)} soroban-budget-core failed with exit code ${exitCode}: ${detail}`, `soroban-budget-core failed with exit code ${exitCode}. Check the job summary or PR comment for details.`, 'BudgetGate failed');
      return;
    }
    // Set before anything else can fail, so a later step gets the snapshot even when commenting or
    // saving fails below; core has finished writing it.
    setSnapshotOutputs(snapshotPath);
    if (errorOutput.trim()) {
      core.info(errorOutput.trim());
    }

    const hasRegression = exitCode === 1;
    // Core wrote the snapshot when it exited 0 or 1; it is read, never changed.
    if (benchmarkPath) {
      writeBenchmark(snapshotPath, benchmarkPath);
    }
    // Set regression_detected immediately after core exits so a later throw cannot leave it as 'false'.
    core.setOutput('regression_detected', hasRegression.toString());
    const measured = countFunctions(snapshotPath);
    if (measured !== undefined) {
      core.setOutput('functions_measured', String(measured));
    }
    core.info(`Core exited with ${exitCode}.`);

    phases.start('Report');
    // With execute, exit 1 can also mean a call failed on the network; the report says which.
    const status = runStatus(exitCode, execute);
    const header = statusHeader(status, badge, commentHeading(commentId, language), language);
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
      ? formatMessage(language, 'overrideAcceptedNote', {
          label: overrideLabel,
          by: acceptedBy ? formatMessage(language, 'overrideBy', { who: acceptedBy }) : '',
          at: acceptedAt ? formatMessage(language, 'overrideAt', { when: acceptedAt }) : '',
        })
      : '';
    // Warn-only mode (#108): the report still shows the regression, and says why it does not block.
    const warnOnlyNote = hasRegression && !acceptedOverride && !failOnRegression
      ? `> **This ${execute ? 'failed check' : 'regression'} does not block the merge:** \`fail-on-regression\` is \`false\` in this workflow, so the step passes with a warning.`
      : '';
    const staleNote = staleFixtureCheck ? await staleFixtureNote(token, fixturePath) : '';
    // Functions the pull request adds or removes (#198); nothing against an empty baseline, where all would be new.
    const changesNote = github.context.payload.pull_request && !baseline.empty ? functionChangesNote(baseline.path, snapshotPath, language) : '';
    const notes = [changesNote, thresholdNote(thresholds, failOnCapWarning), baseline.note ?? '', staleNote, warnOnlyNote].filter(Boolean);
    const note = notes.length ? `${notes.join('\n\n')}\n\n` : '';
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
      historySection = renderPrHistory(merged, language);
      historyHidden = `<!-- budgetgate-pr-history:${JSON.stringify(merged)} -->`;
    }
    const historyBlock = historySection ? `\n\n${historySection}\n${historyHidden}` : '';
    const details: CommentDetails = { commitSha: github.context.sha, coreVersion };
    // Names in core's report come from the fixture, so they must not mention anybody (#120).
    const teamResult: RunResult = hasRegression && !acceptedOverride ? 'failing' : 'passing';
    // One footer, so the comment and the job summary show the same time.
    const footer = commentFooter(details, language);
    const report = teamText(`${commentMarker(commentId)}\n${header}\n\n${note}${noMentions(output)}${overrideNote}${historyBlock}\n\n${footer}`, teamResult);
    const { foldable, visibleNotes } = splitCoreOutput(noMentions(output));
    const foldableLineCount = foldable ? foldable.split('\n').length : 0;
    const shouldCollapse =
      Boolean(foldable) &&
      (collapseMode === 'always' ||
        (collapseMode === 'auto' && !hasRegression && foldableLineCount > COLLAPSE_LINE_THRESHOLD));
    let commentOutput = noMentions(output);
    if (shouldCollapse) {
      const comparedCount = countComparedFunctions(baseline.path, snapshotPath);
      const foldSummaryLine = formatFoldSummary({
        comparedCount,
        hasRegression,
        acceptedOverride,
        execute,
      });
      const notesPrefix = visibleNotes ? `${visibleNotes}\n\n` : '';
      commentOutput = `${notesPrefix}${foldSummaryLine}\n\n<details>\n<summary>Full report (${foldableLineCount} lines)</summary>\n\n${foldable}\n\n</details>`;
    }
    const commentReport = teamText(`${commentMarker(commentId)}\n${header}\n\n${note}${commentOutput}${overrideNote}${historyBlock}\n\n${footer}`, teamResult);

      // The job summary shows the report on every run, including where a comment cannot be posted.
      await writeSummary(report);
      writeReportFile(reportPath, report);
      writeReportOutput(reportFolder, report);
      // A part of a combined report: the combining job writes the comment.
      if (partName) {
        writePart(partName, hasRegression && !acceptedOverride ? 'regression' : 'pass', report);
      }

    // Optional Checks API report (#133).
    if (checkName && token && !fork) {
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
        warnPermission(e, `create check run ${checkName}`, 'check', token, features);
      }
    }

    // Post the markdown table to the PR
    if (github.context.payload.pull_request) {
      // A pull request from a fork gets a read-only token, so the comment fails there. That must
      // not fail the check: the result is decided by core's exit code below.
      // GitHub's comment limit applies to the comment only; the job summary keeps the full report (#64).
      const commentBody = boundCommentBody(commentReport, commentOutput, details);
      let shouldComment = !fork && !partName && commentMode !== 'never' && (commentMode !== 'on-failure' || hasRegression);
      if (shouldComment && commentMode === 'on-change') {
        shouldComment = await reportChanged(token, commentBody, commentId);
      }
      if (shouldComment) {
        try {
          await upsertReportComment(token, commentBody, commentId);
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
      // A bad baseline would affect every later pull request, so the snapshot is checked first
      // (#199). This run's result is already decided and does not change.
      phases.start('Saving');
      const isMergeGroup = github.context.eventName === 'merge_group' || Boolean(github.context.payload.merge_group);
      const snapshotCheck = checkSnapshotFile(snapshotPath);
      const saving = !isMergeGroup && shouldSaveBaseline(saveOn, baselineBranchList);
      if (saving && !snapshotCheck.ok) {
        core.warning(`The snapshot ${snapshotPath} is not saved as the baseline${historyBranch && isDefaultBranchPush() ? ` or added to ${HISTORY_FILE}` : ''}: ${snapshotCheck.reason}. The result of this run is not affected; the previous baseline stays.`);
      } else if (saving && snapshotCheck.ok) {
        const before = baseline.empty ? undefined : countFunctions(baseline.path);
        if (before !== undefined && snapshotCheck.functions < before * FEWER_FUNCTIONS_SHARE) {
          core.warning(`The snapshot ${snapshotPath} has ${snapshotCheck.functions} function${snapshotCheck.functions === 1 ? '' : 's'}, the baseline had ${before}. It is saved as the new baseline, so the missing functions are not compared on later pull requests; if they were left out by mistake, fix the fixture and run again.`);
        }
        core.info(`Saving ${snapshotPath} as the baseline, because event ${github.context.eventName || 'push'} on ${(github.context.ref || '').replace('refs/heads/', '')} is in save-on and baseline-branches.`);
        const savedKey = await saveBaseline(snapshotPath, scope);
        if (savedKey && cacheKeep && token) {
          try {
            await cleanupBaselineCache(token, scope, cacheKeep);
          } catch (e) {
            warnPermission(e, 'clean up old baselines from the cache', 'cache', token, features);
          }
        }
        if (historyBranch && isDefaultBranchPush()) {
          try {
            await appendToHistory(token, historyBranch, snapshotPath, {
              badge: badgeEnabled,
              trend: trendEnabled,
              hasRegression,
              execute,
              historyFile,
              limit: historyLimit,
            });
            const fileUrl = `${github.context.serverUrl}/${github.context.repo.owner}/${github.context.repo.repo}/blob/${historyBranch}/${historyFile}`;
            await core.summary?.addRaw?.(`History updated: [\`${historyFile}\`](${fileUrl}) on \`${historyBranch}\`\n`, true).write?.();
          } catch (e) {
            warnPermission(e, `add the snapshot to ${historyFile} on ${historyBranch}`, 'history', token, features);
          }
        }
      }
    }

    const regressionFailed = hasRegression && !acceptedOverride;
    core.setOutput('regression_detected', regressionFailed.toString());
    // An accepted regression passes the step, so its result is pass; regression_accepted says why.
    core.setOutput('result', regressionFailed ? 'regression' : 'pass');
    core.setOutput('regression_accepted', String(hasRegression && acceptedOverride));

    await finish(phases);

    // require-baseline (#113): a protected branch must not pass without a real comparison. The
    // report is already posted, so it says why.
    if (requireBaseline && !isRealBaseline(baseline.source)) {
      core.setOutput('result', 'error');
      await statusReporter?.('run-failed', measured);
      const msg = `require-baseline is true, but there was no baseline to compare against (baseline-source ${baseline.source}). Run the workflow on the default branch to save one, or commit ${baselinePath}.`;
      await failRun(msg, msg, 'BudgetGate: no baseline');
      return;
    }

    await statusReporter?.(status, measured);
    if (regressionFailed) {
      const comparedCount = countComparedFunctions(baseline.path, snapshotPath);
      const fnPrefix = comparedCount !== null
        ? `Compared ${comparedCount} function${comparedCount === 1 ? '' : 's'}: `
        : '';
      const annotationSummary = execute
        ? `${fnPrefix}resource cost regression or failed call execution detected. See the PR comment or job summary for the full report.`
        : `${fnPrefix}resource cost regression detected. See the PR comment or job summary for the full report.`;
      const msg = `${statusText(status, language)} See the report in the PR comment or the job summary.`;
      if (failOnRegression) {
        await failRun(msg, annotationSummary, 'BudgetGate regression', fixturePath || undefined);
      } else {
        // Core's exit code still decided; only the step's outcome changes. regression_detected
        // stays true, so a later step can still act on it.
        core.warning(`${msg} Not failing the step, because fail-on-regression is false.`);
      }
    } else if (hasRegression) {
      core.info(`${statusText(status, language)} Accepted with the label ${overrideLabel}.`);
    } else {
      core.info(statusText(status, language));
    }

  } catch (error) {
    // A step that fails in the middle of a phase still closes its group, so the error is the last
    // line and is not hidden inside a collapsed group.
    await finish(phases);
    // Invalid inputs and any other failure before or after core ran: the result is still set.
    core.setOutput('result', 'error');
    if (statusReporter && !statusDisabled) await statusReporter('run-failed');
    // Anything thrown must fail the step; a non-Error value would otherwise end the run green.
    const msg = redactSecrets(error instanceof Error ? error.message : String(error), secrets);
    if (partName) {
      writePart(partName, 'failed', `The run stopped before core reported: ${msg}`);
    }
    await failRun(msg, msg, 'BudgetGate failed');
  }
}
