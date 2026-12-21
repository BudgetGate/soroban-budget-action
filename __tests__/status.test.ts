import * as core from '@actions/core';
import { COMMENT_MARKER } from '../src/comment';
import { run } from '../src/run';
import { STATUS, runStatus, statusBadge, statusLabel, statusLine, statusText } from '../src/status';
import { BOT, mockCreateComment, mockExec, mockGetInput, mockPaginate, mockSetFailed, mockSummary, mockUpdateComment } from './helpers/mocks';

// The result in words, without an outside image by default (#151).
describe('status', () => {
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  const body = (): string => {
    const call = mockCreateComment.mock.calls.at(-1) ?? mockUpdateComment.mock.calls.at(-1);
    if (!call) throw new Error('no comment was posted');
    return call[0].body;
  };
  const firstLine = (text: string) => text.split('\n').find((l) => l.trim() !== '' && !l.startsWith('<!--'));

  it.each([
    ['passing', 0, 'false', '**✅ Budget Gate: Passing**: no regression against the baseline.'],
    ['regression', 1, 'false', '**❌ Budget Gate: Regression detected**: a function costs more than the baseline allows.'],
    ['check-failed', 1, 'true', '**❌ Budget Gate: Check failed**: a function costs more than the baseline allows, or a call failed when executed on the network.'],
    ['run-failed', 2, 'false', '**⚠️ Budget Gate: Run failed**: soroban-budget-core did not produce a report.'],
  ])('%s: the first line states the result in words, in the comment and the summary', async (status, exitCode, execute, line) => {
    mockGetInput.mockImplementation(inputs({ execute }));
    mockExec.mockResolvedValue(exitCode);

    await run();

    expect(body().startsWith(`${COMMENT_MARKER}\n${line}\n\n### 📊 Soroban Resource Budget Report`)).toBe(true);
    expect(firstLine(body())).toBe(line);
    expect(firstLine(mockSummary.addRaw.mock.calls[0][0])).toBe(line);
    expect(statusLine(runStatus(exitCode, execute === 'true'))).toBe(line);
    expect(runStatus(exitCode, execute === 'true')).toBe(status);
  });

  it('loads nothing from another site by default', async () => {
    for (const exitCode of [0, 1, 2]) {
      jest.clearAllMocks();
      mockGetInput.mockImplementation(inputs());
      mockExec.mockResolvedValue(exitCode);
      mockPaginate.mockResolvedValue([]);

      await run();

      expect(body()).not.toMatch(/!\[|https?:\/\/(?!github\.com)/);
    }
  });

  it.each([
    [0, '![Budget Gate: Passing](https://img.shields.io/badge/BudgetGate-Passing-success)'],
    [1, '![Budget Gate: Regression detected](https://img.shields.io/badge/BudgetGate-Regression%20detected-red)'],
    [2, '![Budget Gate: Run failed](https://img.shields.io/badge/BudgetGate-Run%20failed-lightgrey)'],
  ])('with status-badge, adds a badge whose alt text is the result (exit %i)', async (exitCode, badge) => {
    mockGetInput.mockImplementation(inputs({ 'status-badge': 'true' }));
    mockExec.mockResolvedValue(exitCode);

    await run();

    expect(body()).toContain(`### 📊 Soroban Resource Budget Report\n\n${badge}`);
    expect(firstLine(body())).toMatch(/^\*\*\S+ Budget Gate: /);
  });

  it('replaces an old comment that still has the image', async () => {
    mockGetInput.mockImplementation(inputs());
    mockPaginate.mockResolvedValue([{ id: 42, user: BOT, body: `${COMMENT_MARKER}\n### 📊 Soroban Resource Budget Report\n\n![BudgetGate Status](https://img.shields.io/badge/BudgetGate-Passing-success)\n\nold report` }]);
    mockExec.mockResolvedValue(1);

    await run();

    expect(mockUpdateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 42 }));
    expect(body()).not.toContain('img.shields.io');
    expect(body()).not.toContain('old report');
    expect(firstLine(body())).toBe('**❌ Budget Gate: Regression detected**: a function costs more than the baseline allows.');
  });

  it('uses the same words in the log and the annotation', async () => {
    mockGetInput.mockImplementation(inputs());
    mockExec.mockResolvedValue(0);
    await run();
    expect(core.info).toHaveBeenLastCalledWith('Budget Gate: Passing: no regression against the baseline.');

    jest.clearAllMocks();
    mockPaginate.mockResolvedValue([]);
    mockGetInput.mockImplementation(inputs());
    mockExec.mockResolvedValue(1);
    await run();
    expect(mockSetFailed).toHaveBeenCalledWith('Budget Gate: Regression detected: a function costs more than the baseline allows. See the report in the PR comment or the job summary.');
  });

  it('refuses a status-badge value other than true or false', async () => {
    mockGetInput.mockImplementation(inputs({ 'status-badge': 'yes' }));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith('status-badge must be true or false, not "yes"');
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('gives every state a symbol and a word, never colour alone', () => {
    for (const [name, s] of Object.entries(STATUS)) {
      expect(s.symbol).not.toBe('');
      const label = statusLabel(name as keyof typeof STATUS);
      expect(label).not.toBe('');
      expect(statusText(name as keyof typeof STATUS)).toContain(label);
      expect(statusBadge(name as keyof typeof STATUS)).toMatch(new RegExp(`^!\\[Budget Gate: ${label}\\]`));
      // Spanish words every state itself, not through the English fallback.
      expect(statusLabel(name as keyof typeof STATUS, 'es')).not.toBe(label);
    }
  });

  it('writes the status line in the report language, also in the failed-run comment', async () => {
    mockGetInput.mockImplementation(inputs({ language: 'es' }));
    mockExec.mockResolvedValue(2);

    await run();

    expect(firstLine(body())).toBe('**⚠️ Budget Gate: Ejecución fallida**: soroban-budget-core no generó un informe.');
    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringMatching(/^Budget Gate: Ejecución fallida: /));
  });
});
