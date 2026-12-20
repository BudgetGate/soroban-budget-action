// The result of a run, worded once (#151). The comment, the job summary, the log and the step's
// annotation all take their words from here, so they cannot drift apart.
export type RunStatus = 'passing' | 'regression' | 'check-failed' | 'run-failed';

interface StatusWords {
  // A symbol and a word, so colour is never the only sign of the result.
  symbol: string;
  label: string;
  detail: string;
  // shields.io colour, for the optional badge.
  colour: string;
}

export const STATUS: Record<RunStatus, StatusWords> = {
  passing: { symbol: '✅', label: 'Passing', detail: 'no regression against the baseline.', colour: 'success' },
  regression: { symbol: '❌', label: 'Regression detected', detail: 'a function costs more than the baseline allows.', colour: 'red' },
  'check-failed': { symbol: '❌', label: 'Check failed', detail: 'a function costs more than the baseline allows, or a call failed when executed on the network.', colour: 'red' },
  'run-failed': { symbol: '⚠️', label: 'Run failed', detail: 'soroban-budget-core did not produce a report.', colour: 'lightgrey' },
};

// runStatus maps core's exit code to a status: 0 passes, 1 is a regression (with execute, it can
// also be a call that failed on the network), anything else is a failed run.
export function runStatus(exitCode: number, execute: boolean): RunStatus {
  if (exitCode === 0) return 'passing';
  if (exitCode === 1) return execute ? 'check-failed' : 'regression';
  return 'run-failed';
}

// statusText is the plain sentence for the log and annotations, e.g.
// "Budget Gate: Regression detected: a function costs more than the baseline allows."
export function statusText(status: RunStatus): string {
  const s = STATUS[status];
  return `Budget Gate: ${s.label}: ${s.detail}`;
}

// statusLine is the first visible line of the comment and the summary, so it is what email
// notifications and comment previews show.
export function statusLine(status: RunStatus): string {
  const s = STATUS[status];
  return `**${s.symbol} Budget Gate: ${s.label}**: ${s.detail}`;
}

// statusBadge is the shields.io badge, only when the status-badge input asks for it: by default the
// comment loads nothing from another site. Its alt text states the result for screen readers and
// for places where the image is blocked.
export function statusBadge(status: RunStatus): string {
  const s = STATUS[status];
  const text = (v: string) => encodeURIComponent(v).replace(/-/g, '--');
  return `![Budget Gate: ${s.label}](https://img.shields.io/badge/BudgetGate-${text(s.label)}-${s.colour})`;
}

// statusHeader is the top of every report: the status line, the title, then the badge if asked for.
// heading is the report title; with comment-id set it names the report (commentHeading).
export function statusHeader(status: RunStatus, badge: boolean, heading = '### 📊 Soroban Resource Budget Report'): string {
  return `${statusLine(status)}\n\n${heading}${badge ? `\n\n${statusBadge(status)}` : ''}`;
}
