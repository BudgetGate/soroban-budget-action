// Builds the Action's reports from stored core fixtures and prints them as Markdown, so a change
// to the comment's layout can be reviewed as GitHub renders it (#209).
//
//   node scripts/report-preview.mjs                 # Markdown on stdout
//   node scripts/report-preview.mjs --out preview   # also writes one .md per case into preview/
//
// It runs the committed dist/index.js the way a workflow does, in a temporary folder, with a stub
// core that prints a stored report from __tests__/fixtures/reports/ and exits with the matching
// code. No network, token or npm package is needed, so it works on pull requests from forks.
// Cases: pass, regression, new functions, no baseline, failed run and execution.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist', 'index.js');
const SNAPSHOTS = path.join(ROOT, '__tests__', 'fixtures', 'snapshots');
const REPORTS = path.join(ROOT, '__tests__', 'fixtures', 'reports');
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';

// Each case names the stored core report and snapshot, the core exit code, and the inputs that
// put the Action on that path.
export const CASES = [
  { name: 'pass', title: 'Passing (no change)', exit: 0, report: 'pass.md', snapshot: 'core-2.0-counter-v1.json', baseline: 'core-2.0-counter-v1.json' },
  { name: 'regression', title: 'Regression', exit: 1, report: 'regression.md', snapshot: 'core-2.0-counter-v2.json', baseline: 'core-2.0-counter-v1.json' },
  { name: 'new-functions', title: 'New functions', exit: 0, report: 'new-functions.md', snapshot: 'preview-new-functions.json', baseline: 'core-2.0-counter-v1.json' },
  { name: 'no-baseline', title: 'No baseline', exit: 0, report: 'no-baseline.md', snapshot: 'core-2.0-counter-v1.json', baseline: null },
  { name: 'failed-run', title: 'Failed run (core exit 2)', exit: 2, report: null, snapshot: null, baseline: null, stderr: 'soroban-budget-core: cannot reach the RPC server https://rpc.invalid (connection refused)' },
  { name: 'execution', title: 'Execution (call failed on the network)', exit: 1, report: 'execution.md', snapshot: 'preview-execution.json', baseline: null, execute: true },
];

const STUB_CORE = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('budget-core 0.2.8-preview');
  process.exit(0);
}
const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
if (process.env.PREVIEW_SNAPSHOT) {
  const out = valueOf('--output-json');
  if (!out) { console.error('preview core: --output-json missing'); process.exit(99); }
  fs.copyFileSync(process.env.PREVIEW_SNAPSHOT, out);
}
if (process.env.PREVIEW_REPORT) process.stdout.write(fs.readFileSync(process.env.PREVIEW_REPORT, 'utf8'));
if (process.env.PREVIEW_STDERR) process.stderr.write(process.env.PREVIEW_STDERR + '\\n');
process.exit(Number(process.env.PREVIEW_EXIT || 0));
`;

function runCase(item, outDir) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `report-preview-${item.name}-`));
  try {
    fs.writeFileSync(path.join(work, 'fixture.json'), '{"calls":[]}\n');
    if (item.baseline) fs.copyFileSync(path.join(SNAPSHOTS, item.baseline), path.join(work, 'baseline.json'));
    const core = path.join(work, 'budget-core');
    fs.writeFileSync(core, STUB_CORE, { mode: 0o755 });
    const eventPath = path.join(work, 'event.json');
    fs.writeFileSync(eventPath, JSON.stringify({
      repository: { default_branch: 'main', full_name: 'BudgetGate/soroban-budget-action' },
      ref: 'refs/heads/preview',
      before: '0'.repeat(40),
      after: SHA,
    }));
    const reportPath = path.join(work, 'report.md');
    const summaryPath = path.join(work, 'summary.md');
    fs.writeFileSync(summaryPath, '');
    const env = {
      PATH: process.env.PATH,
      HOME: work,
      GITHUB_ACTION: `report-preview-${item.name}`,
      GITHUB_REPOSITORY: 'BudgetGate/soroban-budget-action',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_REF: 'refs/heads/preview',
      GITHUB_SHA: SHA,
      GITHUB_RUN_ID: '1',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_JOB: 'report-preview',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_API_URL: 'https://api.github.com',
      GITHUB_WORKSPACE: work,
      GITHUB_STEP_SUMMARY: summaryPath,
      RUNNER_TEMP: work,
      'INPUT_GITHUB-TOKEN': '',
      'INPUT_BINARY-PATH': core,
      'INPUT_FIXTURE-PATH': 'fixture.json',
      'INPUT_BASELINE-PATH': item.baseline ? 'baseline.json' : 'missing-baseline.json',
      'INPUT_REPORT-PATH': reportPath,
      'INPUT_COMMENT': 'never',
      'INPUT_ANNOTATIONS': 'false',
      'INPUT_EXECUTE': item.execute ? 'true' : 'false',
      'INPUT_SAVE-ON': 'push',
      'INPUT_BASELINE-BRANCHES': 'main',
      'INPUT_LANGUAGE': 'en',
      'INPUT_STATUS-BADGE': 'false',
      PREVIEW_EXIT: String(item.exit),
      PREVIEW_REPORT: item.report ? path.join(REPORTS, item.report) : '',
      PREVIEW_SNAPSHOT: item.snapshot ? path.join(SNAPSHOTS, item.snapshot) : '',
      PREVIEW_STDERR: item.stderr ?? '',
    };
    const result = spawnSync(process.execPath, [DIST], { cwd: work, env, encoding: 'utf8' });
    // Pass and pass-like runs exit 0; regression, failed run and execution fail the step (exit 1).
    const want = item.exit === 0 ? 0 : 1;
    if (result.status !== want) {
      throw new Error(`${item.name}: the Action exited ${result.status}, expected ${want}\n${result.stdout}\n${result.stderr}`);
    }
    if (!fs.existsSync(reportPath)) throw new Error(`${item.name}: the Action did not write its report`);
    const report = normalize(fs.readFileSync(reportPath, 'utf8'));
    if (outDir) fs.writeFileSync(path.join(outDir, `${item.name}.md`), report);
    return report;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// normalize replaces the parts that change on every run (the footer time and the baseline's age)
// so that a comparison with the base branch shows only real changes to the report (#209).
export function normalize(report) {
  return report
    .replace(/· \d{4}-\d{2}-\d{2}T[0-9:.]+Z/g, '· <time>')
    .replace(/age: \d+ days?/g, 'age: <age>');
}

function main() {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf('--out');
  const outDir = outIndex >= 0 ? path.resolve(args[outIndex + 1] ?? 'preview') : null;
  if (outDir) fs.mkdirSync(outDir, { recursive: true });
  const sections = [];
  for (const item of CASES) {
    const report = runCase(item, outDir);
    sections.push(`## ${item.title}\n\n${report.trim()}\n`);
  }
  process.stdout.write(`${sections.join('\n---\n\n')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
