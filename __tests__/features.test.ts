import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as core from '@actions/core';
import * as github from '@actions/github';
import {
  applyCommentPlaceholders,
  formatCommentPermissionWarning,
  formatHistoryPermissionWarning,
  isForkPullRequest,
  parseFailOnRegression,
  wrapReportWithCustomText,
  writeReportFile,
} from '../src/run';
import { COMMENT_MARKER } from '../src/comment';

describe('fail-on-regression (#108)', () => {
  test('parses true, false, and empty (default true)', () => {
    expect(parseFailOnRegression('')).toBe(true);
    expect(parseFailOnRegression('true')).toBe(true);
    expect(parseFailOnRegression(' TRUE ')).toBe(true);
    expect(parseFailOnRegression('false')).toBe(false);
    expect(parseFailOnRegression(' False ')).toBe(false);
  });

  test('rejects invalid values', () => {
    expect(() => parseFailOnRegression('yes')).toThrow(/fail-on-regression must be true or false/);
    expect(() => parseFailOnRegression('0')).toThrow(/fail-on-regression must be true or false/);
  });
});

describe('report-path (#111)', () => {
  test('writes unique UTF-8 files with a single trailing newline in RUNNER_TEMP', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-test-'));
    const prevTemp = process.env.RUNNER_TEMP;
    process.env.RUNNER_TEMP = tmpDir;
    try {
      const p1 = writeReportFile('# Report 1\n\n');
      const p2 = writeReportFile('# Report 2');
      expect(p1).not.toBe(p2);
      expect(p1.startsWith(tmpDir)).toBe(true);
      expect(fs.readFileSync(p1, 'utf8')).toBe('# Report 1\n');
      expect(fs.readFileSync(p2, 'utf8')).toBe('# Report 2\n');
    } finally {
      if (prevTemp === undefined) {
        delete process.env.RUNNER_TEMP;
      } else {
        process.env.RUNNER_TEMP = prevTemp;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('rejects relative path traversal outside working directory', () => {
    expect(() => writeReportFile('hello', '../../outside.md')).toThrow(/must not escape/);
  });
});

describe('custom comment text (#120)', () => {
  test('replaces documented placeholders and warns on unknown ones', () => {
    const warnSpy = jest.spyOn(core, 'warning').mockImplementation(() => undefined);
    try {
      const out = applyCommentPlaceholders(
        'Result={{result}} Commit={{commit}} Run={{run_url}} Unknown={{foo}}',
        { result: 'regression', commit: 'abc123', run_url: 'https://github.com/o/r/actions/runs/1' },
      );
      expect(out).toBe('Result=regression Commit=abc123 Run=https://github.com/o/r/actions/runs/1 Unknown={{foo}}');
      expect(warnSpy).toHaveBeenCalledWith('Unknown comment placeholder: {{foo}}');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('wraps report with header and footer while keeping COMMENT_MARKER first and respecting 65536 limit', () => {
    const base = `${COMMENT_MARKER}\n### Report\nBody`;
    expect(wrapReportWithCustomText(base, '', '')).toBe(base);

    const wrapped = wrapReportWithCustomText(base, 'Top', 'Bottom');
    expect(wrapped.startsWith(`${COMMENT_MARKER}\nTop\n\n### Report\nBody\n\nBottom`)).toBe(true);

    const huge = 'x'.repeat(70000);
    const limited = wrapReportWithCustomText(base, huge, huge);
    expect(limited.length).toBeLessThanOrEqual(65536);
    expect(limited).toContain('### Report\nBody');
  });
});

describe('permission warnings (#123)', () => {
  test('detects fork pull requests', () => {
    const origPayload = github.context.payload;
    try {
      github.context.payload = {
        pull_request: {
          number: 1,
          head: { repo: { full_name: 'fork/repo', fork: true } },
          base: { repo: { full_name: 'BudgetGate/soroban-budget-action' } },
        },
      };
      expect(isForkPullRequest()).toBe(true);

      github.context.payload = {
        pull_request: {
          number: 1,
          head: { repo: { full_name: 'BudgetGate/soroban-budget-action', fork: false } },
          base: { repo: { full_name: 'BudgetGate/soroban-budget-action' } },
        },
      };
      expect(isForkPullRequest()).toBe(false);
    } finally {
      github.context.payload = origPayload;
    }
  });

  test('formats 403 comment and history permission warnings with exact YAML', () => {
    const err403 = Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
    const commentMsg = formatCommentPermissionWarning(err403);
    expect(commentMsg).toContain('pull-requests: write');
    expect(commentMsg).toContain('Workflow permissions');

    const historyMsg = formatHistoryPermissionWarning(err403, 'budgetgate-history');
    expect(historyMsg).toContain('contents: write');

    const otherErr = new Error('network timeout');
    expect(formatCommentPermissionWarning(otherErr)).toContain('network timeout');
  });

  test('README documents permissions for all permission-requiring features', () => {
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    expect(readme).toContain('pull-requests: write');
    expect(readme).toContain('contents: write');
    expect(readme).toContain('issues: write');
    expect(readme).toContain('checks: write');
  });
});
