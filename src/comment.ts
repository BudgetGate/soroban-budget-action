import * as core from '@actions/core';
import * as github from '@actions/github';
import { formatMessage } from './i18n';

// Hidden marker that identifies the Budget Gate report comment on a PR.
// Without a comment id this is exactly the marker used by earlier versions, so
// existing comments keep being updated. With an id, each id gets its own marker.
export const COMMENT_MARKER = '<!-- budgetgate-report -->';

// Characters that cannot break out of an HTML comment.
const SAFE_COMMENT_ID = /^[A-Za-z0-9._-]+$/;

export function validateCommentId(value: string): string {
  const v = (value || '').trim();
  if (v === '') return '';
  if (!SAFE_COMMENT_ID.test(v)) {
    throw new Error(`comment-id must contain only letters, digits, '.', '_', or '-': ${JSON.stringify(value)}`);
  }
  return v;
}

export function commentMarker(commentId?: string): string {
  const id = validateCommentId(commentId || '');
  if (!id) return COMMENT_MARKER;
  return `<!-- budgetgate-report:${id} -->`;
}

export function commentHeading(commentId?: string, language?: string): string {
  const id = validateCommentId(commentId || '');
  return id ? formatMessage(language, 'headingWithId', { id }) : formatMessage(language, 'heading');
}

interface IssueComment {
  id: number;
  body?: string | null;
  created_at?: string;
  user?: { login: string; type: string } | null;
}

export async function ownCommentMatcher(octokit: ReturnType<typeof github.getOctokit>): Promise<(c: IssueComment) => boolean> {
  try {
    const { data } = await octokit.rest.users.getAuthenticated();
    return (c) => c.user?.login === data.login;
  } catch {
    return (c) => c.user?.type === 'Bot';
  }
}

export interface CommentDetails {
  commitSha?: string;
  runUrl?: string;
  coreVersion?: string;
  timestamp?: string;
}

export function commentFooter(details?: CommentDetails, language?: string): string {
  const sha = details?.commitSha || github.context.sha || 'unknown';
  const { serverUrl, repo, runId } = github.context;
  const runUrl = details?.runUrl || `${serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${runId}`;
  const version = details?.coreVersion || formatMessage(language, 'unknown');
  const time = details?.timestamp || new Date().toISOString();
  return `${formatMessage(language, 'footerPrefix')} · ${formatMessage(language, 'footerCommit')} \`${sha.substring(0, 7)}\` · [${formatMessage(language, 'footerWorkflowRun')}](${runUrl}) · ${formatMessage(language, 'footerCore')} ${version} · ${time}`;
}

function ownCommentsWithMarker(comments: unknown[], marker: string, isOwn: (c: IssueComment) => boolean): IssueComment[] {
  return (comments as IssueComment[])
    .filter((c) => c.body?.includes(marker) && isOwn(c))
    .sort((a, b) => {
      const ta = a.created_at ? Date.parse(a.created_at) : 0;
      const tb = b.created_at ? Date.parse(b.created_at) : 0;
      if (ta !== tb) return ta - tb;
      return a.id - b.id;
    });
}

// upsertReportComment keeps one report per comment id on a PR: it updates this
// Action's newest comment that carries the marker, removes any older duplicates
// written by the same identity, or creates one. A failure to delete is a warning.
export async function upsertReportComment(token: string, body: string, commentId?: string, prNumber?: number): Promise<void> {
  const pr = prNumber !== undefined ? { number: prNumber } : github.context.payload.pull_request;
  if (!pr) {
    return;
  }
  const marker = commentMarker(commentId);
  const octokit = github.getOctokit(token);
  const issue = {
    owner: github.context.repo.owner,
    repo: github.context.repo.repo,
    issue_number: pr.number,
  };
  const comments = await octokit.paginate(octokit.rest.issues.listComments, { ...issue, per_page: 100 });
  const isOwn = await ownCommentMatcher(octokit);
  const ownMatches = ownCommentsWithMarker(comments, marker, isOwn);

  if (ownMatches.length === 0) {
    await octokit.rest.issues.createComment({ ...issue, body });
    core.info('Posted PR comment.');
    return;
  }

  const newest = ownMatches[ownMatches.length - 1]!;
  await octokit.rest.issues.updateComment({ owner: issue.owner, repo: issue.repo, comment_id: newest.id, body });
  core.info(`Updated PR comment ${newest.id}.`);

  for (const dup of ownMatches.slice(0, -1)) {
    try {
      await octokit.rest.issues.deleteComment({ owner: issue.owner, repo: issue.repo, comment_id: dup.id });
      core.info(`Removed duplicate PR comment ${dup.id}.`);
    } catch (e) {
      core.warning(`Could not remove duplicate PR comment ${dup.id}: ${e}`);
    }
  }
}

// reportContent drops the parts of a report comment that change on every run: the in-progress
// note, the recent-runs history and the footer (run link and time). What is left is the result.
export function reportContent(body: string): string {
  return body
    .replace(/^> ⏳ A newer commit[^\n]*\n\n/, '')
    .replace(/<details><summary>Recent runs<\/summary>[\s\S]*?<\/details>/, '')
    .replace(/<!--\s*budgetgate-pr-history:.*?-->/s, '')
    .replace(/\*Generated by BudgetGate\*[^\n]*\s*$/, '')
    .trim();
}

// reportChanged returns true when there is no existing own report comment for this id, or its
// result differs from the one about to be posted (see reportContent). Used by `on-change`.
export async function reportChanged(token: string, body: string, commentId?: string): Promise<boolean> {
  const pr = github.context.payload.pull_request;
  if (!pr) return true;
  const marker = commentMarker(commentId);
  const octokit = github.getOctokit(token);
  const issue = { owner: github.context.repo.owner, repo: github.context.repo.repo, issue_number: pr.number };
  const comments = await octokit.paginate(octokit.rest.issues.listComments, { ...issue, per_page: 100 });
  const isOwn = await ownCommentMatcher(octokit);
  const ownMatches = ownCommentsWithMarker(comments, marker, isOwn);
  const existing = ownMatches[ownMatches.length - 1];
  if (!existing) return true;
  return reportContent(existing.body ?? '') !== reportContent(body);
}

// Mark an existing report comment as being regenerated, keeping the previous report below.
export async function markCommentInProgress(token: string, details?: CommentDetails, commentId?: string, language?: string): Promise<void> {
  const pr = github.context.payload.pull_request;
  if (!pr) return;
  const marker = commentMarker(commentId);
  const octokit = github.getOctokit(token);
  const issue = {
    owner: github.context.repo.owner,
    repo: github.context.repo.repo,
    issue_number: pr.number,
  };
  try {
    const comments = await octokit.paginate(octokit.rest.issues.listComments, { ...issue, per_page: 100 });
    const isOwn = await ownCommentMatcher(octokit);
    const ownMatches = ownCommentsWithMarker(comments, marker, isOwn);
    const existing = ownMatches[ownMatches.length - 1];
    if (!existing || !existing.body) return;
    const sha = details?.commitSha || github.context.sha;
    const { serverUrl, repo, runId } = github.context;
    const runUrl = details?.runUrl || `${serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${runId}`;
    const note = formatMessage(language, 'inProgressNote', { sha: sha.substring(0, 7), runUrl });
    if (existing.body.startsWith(note)) return;
    await octokit.rest.issues.updateComment({ owner: issue.owner, repo: issue.repo, comment_id: existing.id, body: note + existing.body });
    core.info(`Marked PR comment ${existing.id} as in progress.`);
  } catch (e) {
    core.warning(`Could not mark the PR comment as in progress: ${e}`);
  }
}

export interface PrHistoryEntry {
  commit: string;
  cpu: number | null;
  result: 'pass' | 'fail';
}

export function parsePrHistory(body: string): PrHistoryEntry[] {
  const m = body.match(/<!--\s*budgetgate-pr-history:(.*?)-->/s);
  if (!m?.[1]) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(m[1].trim());
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: PrHistoryEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') return [];
    const o = item as Record<string, unknown>;
    if (typeof o.commit !== 'string' || !/^[0-9a-f]{7,40}$/i.test(o.commit)) return [];
    if (o.cpu !== null && (typeof o.cpu !== 'number' || !Number.isFinite(o.cpu))) return [];
    if (o.result !== 'pass' && o.result !== 'fail') return [];
    out.push({ commit: o.commit, cpu: o.cpu as number | null, result: o.result as 'pass' | 'fail' });
  }
  return out.slice(-5);
}

export function renderPrHistory(entries: PrHistoryEntry[], language?: string): string {
  if (!entries.length) return '';
  const rows = entries.map((e) => `| \`${e.commit.substring(0, 7)}\` | ${e.cpu === null ? formatMessage(language, 'unknown') : e.cpu} | ${e.result} |`).join('\n');
  return `<details><summary>${formatMessage(language, 'recentRunsSummary')}</summary>\n\n| ${formatMessage(language, 'recentRunsColCommit')} | ${formatMessage(language, 'recentRunsColCpu')} | ${formatMessage(language, 'recentRunsColResult')} |\n|---|---:|---|\n${rows}\n\n</details>`;
}

// GitHub rejects issue comment bodies over 65,536 characters (#64). A longer report is cut to a
// little under the limit, leaving room for the note that says so.
export const COMMENT_LIMIT = 65536;
const TRUNCATED_LENGTH = COMMENT_LIMIT - 512;

// boundCommentBody returns the body unchanged when GitHub accepts it. Otherwise it drops rows from
// the end of `report` (core's table, which is inside `body`) and says the full report is in the job
// summary. The marker line, the badge, the PR history data and the footer are kept, so the comment
// is still found and updated in place.
export function boundCommentBody(body: string, report: string, details?: CommentDetails): string {
  if (body.length <= COMMENT_LIMIT) return body;
  const { serverUrl, repo, runId } = github.context;
  const runUrl = details?.runUrl || `${serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${runId}`;
  const note = `\n\n> ✂️ **Report truncated:** it is longer than GitHub's ${COMMENT_LIMIT.toLocaleString('en-US')}-character comment limit, so some rows are not shown here. The full report is in the job summary of the [workflow run](${runUrl}).`;
  const at = report ? body.indexOf(report) : -1;
  if (at >= 0) {
    const room = TRUNCATED_LENGTH - (body.length - report.length) - note.length;
    if (room > 0) {
      return body.slice(0, at) + wholeLines(report, room) + note + body.slice(at + report.length);
    }
  }
  // The rest of the body alone is too long: keep whole lines from the top, marker first.
  return wholeLines(body, TRUNCATED_LENGTH - note.length) + note;
}

// wholeLines returns the longest run of complete lines from the start of text within max characters.
function wholeLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf('\n', max);
  return cut > 0 ? text.slice(0, cut) : '';
}

export function failedRunComment(exitCode: number, details?: CommentDetails, commentId?: string, language?: string): string {
  const { serverUrl, repo, runId } = github.context;
  const runUrl = details?.runUrl || `${serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${runId}`;
  const hint = exitCode === 2 ? formatMessage(language, 'failedRunHint') : '';
  const marker = commentMarker(commentId);
  const heading = commentHeading(commentId, language);
  const footer = details ? `\n\n${commentFooter(details, language)}` : '';
  return `${marker}\n${heading}\n\n![BudgetGate Status](https://img.shields.io/badge/BudgetGate-Run%20Failed-lightgrey)\n\n${formatMessage(language, 'failedRunBody', { exitCode, runUrl })}${hint}${footer}`;
}

export function skippedRunComment(details?: CommentDetails, commentId?: string, language?: string): string {
  const sha = (details?.commitSha || github.context.sha || 'unknown').substring(0, 7);
  const { serverUrl, repo, runId } = github.context;
  const runUrl = details?.runUrl || `${serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${runId}`;
  const marker = commentMarker(commentId);
  const heading = commentHeading(commentId, language);
  const footer = details ? `\n\n${commentFooter(details, language)}` : '';
  return `${marker}\n${heading}\n\n![BudgetGate Status](https://img.shields.io/badge/BudgetGate-Skipped-lightgrey)\n\n${formatMessage(language, 'skippedRunBody', { sha, runUrl })}${footer}`;
}

export async function updateExistingSkippedComment(token: string, body: string, commentId?: string): Promise<boolean> {
  const pr = github.context.payload.pull_request;
  if (!pr) return false;
  const marker = commentMarker(commentId);
  const octokit = github.getOctokit(token);
  const issue = {
    owner: github.context.repo.owner,
    repo: github.context.repo.repo,
    issue_number: pr.number,
  };
  const comments = await octokit.paginate(octokit.rest.issues.listComments, { ...issue, per_page: 100 });
  const isOwn = await ownCommentMatcher(octokit);
  const ownMatches = ownCommentsWithMarker(comments, marker, isOwn);
  if (ownMatches.length === 0) {
    return false;
  }
  const newest = ownMatches[ownMatches.length - 1]!;
  await octokit.rest.issues.updateComment({ owner: issue.owner, repo: issue.repo, comment_id: newest.id, body });
  core.info(`Updated PR comment ${newest.id} with skipped notice.`);
  return true;
}
