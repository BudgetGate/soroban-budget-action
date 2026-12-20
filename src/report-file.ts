import * as core from '@actions/core';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// The report file (#111): the same Markdown as the job summary, written outside the checkout so it
// cannot be committed by accident, and named per step so a second step does not overwrite the first.

// insideOf is true when target is dir itself or below it.
function insideOf(target: string, dir: string): boolean {
  const rel = path.relative(dir, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// checkout is the folder actions/checkout uses; outside Actions, the working directory.
function checkout(): string {
  return path.resolve(process.env.GITHUB_WORKSPACE || process.cwd());
}

// reportDir returns the folder for the report file: report-dir when set, else the runner's
// temporary folder. A folder inside the checkout is refused, since files there can be committed.
export function reportDir(input: string): string {
  const value = input.trim();
  if (!value) {
    return path.resolve(process.env.RUNNER_TEMP || os.tmpdir());
  }
  const dir = path.resolve(checkout(), value);
  if (insideOf(dir, checkout())) {
    throw new Error(`report-dir ${JSON.stringify(value)} is inside the checkout, where the report could be committed by accident. Use a folder outside it, such as \${{ runner.temp }}/budgetgate-reports.`);
  }
  return dir;
}

// reportFileName is unique per step and run attempt: GITHUB_ACTION differs for every step of a job
// (a second use of the Action gets a suffix), and a re-run gets a new attempt number.
export function reportFileName(): string {
  const safe = (value: string | undefined, fallback: string) => (value || fallback).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '') || fallback;
  return `budgetgate-report-${safe(process.env.GITHUB_JOB, 'job')}-${safe(process.env.GITHUB_ACTION, 'step')}-${safe(process.env.GITHUB_RUN_ATTEMPT, '1')}.md`;
}

// reportFileText is UTF-8 Markdown with \n line endings and exactly one newline at the end, on
// every system.
export function reportFileText(report: string): string {
  return `${report.replace(/\r\n?/g, '\n').replace(/\n+$/, '')}\n`;
}

// writeReportFile writes the report and sets report-path. Failing to write it is a warning: the
// report is still in the summary and the comment.
export function writeReportFile(dir: string, report: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, reportFileName());
    fs.writeFileSync(file, reportFileText(report), { encoding: 'utf8' });
    core.setOutput('report-path', file);
  } catch (e) {
    core.setOutput('report-path', '');
    core.warning(`Could not write the report file: ${e}`);
  }
}
