import { formatMessage } from './i18n';
import type { ReportMessages } from './i18n/en';

// The result of a run, worded once (#151). The comment, the job summary, the log and the step's
// annotation all take their words from here, in the run's language, so they cannot drift apart.
export type RunStatus = 'passing' | 'regression' | 'check-failed' | 'run-failed' | 'skipped';

interface StatusStyle {
  // A symbol and a word, so colour is never the only sign of the result.
  symbol: string;
  label: keyof ReportMessages;
  detail: keyof ReportMessages;
  // shields.io colour, for the optional badge.
  colour: string;
}

export const STATUS: Record<RunStatus, StatusStyle> = {
  passing: { symbol: '✅', label: 'statusPassing', detail: 'statusPassingDetail', colour: 'success' },
  regression: { symbol: '❌', label: 'statusRegression', detail: 'statusRegressionDetail', colour: 'red' },
  'check-failed': { symbol: '❌', label: 'statusCheckFailed', detail: 'statusCheckFailedDetail', colour: 'red' },
  'run-failed': { symbol: '⚠️', label: 'statusRunFailed', detail: 'statusRunFailedDetail', colour: 'lightgrey' },
  skipped: { symbol: '⏭️', label: 'statusSkipped', detail: 'statusSkippedDetail', colour: 'lightgrey' },
};

// runStatus maps core's exit code to a status: 0 passes, 1 is a regression (with execute, it can
// also be a call that failed on the network), anything else is a failed run.
export function runStatus(exitCode: number, execute: boolean): RunStatus {
  if (exitCode === 0) return 'passing';
  if (exitCode === 1) return execute ? 'check-failed' : 'regression';
  return 'run-failed';
}

// statusLabel is the word for the result, e.g. "Regression detected".
export function statusLabel(status: RunStatus, language?: string): string {
  return formatMessage(language, STATUS[status].label);
}

function words(status: RunStatus, language?: string): { name: string; label: string; detail: string } {
  return {
    name: formatMessage(language, 'statusName'),
    label: statusLabel(status, language),
    detail: formatMessage(language, STATUS[status].detail),
  };
}

// statusText is the plain sentence for the log and annotations, e.g.
// "Budget Gate: Regression detected: a function costs more than the baseline allows."
export function statusText(status: RunStatus, language?: string): string {
  const { name, label, detail } = words(status, language);
  return `${name}: ${label}: ${detail}`;
}

// statusLine is the first visible line of the comment and the summary, so it is what email
// notifications and comment previews show.
export function statusLine(status: RunStatus, language?: string): string {
  const { name, label, detail } = words(status, language);
  return `**${STATUS[status].symbol} ${name}: ${label}**: ${detail}`;
}

// badgeUrl is the shields.io image for a status. It is only shown when the status-badge input asks
// for it: by default the report loads nothing from another site.
export function badgeUrl(status: RunStatus, language?: string): string {
  const text = (v: string) => encodeURIComponent(v).replace(/-/g, '--');
  return `https://img.shields.io/badge/BudgetGate-${text(statusLabel(status, language))}-${STATUS[status].colour}`;
}

// statusBadge is the badge as Markdown. Its alt text states the result for screen readers and for
// places where the image is blocked.
export function statusBadge(status: RunStatus, language?: string): string {
  const { name, label } = words(status, language);
  return `![${name}: ${label}](${badgeUrl(status, language)})`;
}

// statusHeader is the top of every report: the status line, the title, then the badge if asked for.
// heading is the report title (commentHeading, which names the report when comment-id is set).
export function statusHeader(status: RunStatus, badge: boolean, heading: string, language?: string): string {
  return `${statusLine(status, language)}\n\n${heading}${badge ? `\n\n${statusBadge(status, language)}` : ''}`;
}
