import * as core from '@actions/core';
import { parseFailOnRegression, run } from '../src/run';
import { mockCreateComment, mockExec, mockGetInput, mockSetFailed, mockSetOutput, mockSummary } from './helpers/mocks';

// fail-on-regression: false makes a regression a warning; a run that cannot compare still fails (#108).
describe('fail-on-regression', () => {
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  const NOTE = '> **This regression does not block the merge:** `fail-on-regression` is `false` in this workflow, so the step passes with a warning.';
  const comment = () => mockCreateComment.mock.calls[0][0].body as string;
  const output = () => mockSetOutput.mock.calls.filter(([n]) => n === 'regression_detected').map(([, v]) => v).at(-1);

  it.each([
    ['true', 0, false, 'false'],
    ['true', 1, true, 'true'],
    ['true', 2, true, 'false'],
    ['false', 0, false, 'false'],
    ['false', 1, false, 'true'],
    ['false', 2, true, 'false'],
    ['', 1, true, 'true'],
  ])('fail-on-regression %j, core exits %i: fails=%s, regression_detected=%s', async (value, exitCode, fails, detected) => {
    mockGetInput.mockImplementation(inputs({ 'fail-on-regression': value }));
    mockExec.mockResolvedValue(exitCode);

    await run();

    expect(mockSetFailed.mock.calls.length > 0).toBe(fails);
    expect(output()).toBe(detected);
  });

  it('says in the comment and the summary that the regression does not block, and warns instead of failing', async () => {
    mockGetInput.mockImplementation(inputs({ 'fail-on-regression': 'false' }));
    mockExec.mockResolvedValue(1);

    await run();

    expect(comment()).toContain('**❌ Budget Gate: Regression detected**: a function costs more than the baseline allows.');
    expect(comment()).toContain(NOTE);
    expect(mockSummary.addRaw).toHaveBeenCalledWith(expect.stringContaining(NOTE));
    expect(core.warning).toHaveBeenCalledWith('Budget Gate: Regression detected: a function costs more than the baseline allows. See the report in the PR comment or the job summary. Not failing the step, because fail-on-regression is false.');
    expect(core.error).not.toHaveBeenCalled();
  });

  it('has no note on a pass or when the step fails as usual', async () => {
    for (const [value, exitCode] of [['false', 0], ['true', 1]] as const) {
      jest.clearAllMocks();
      mockGetInput.mockImplementation(inputs({ 'fail-on-regression': value }));
      mockExec.mockResolvedValue(exitCode);

      await run();

      expect(comment()).not.toContain('does not block the merge');
    }
  });

  it('covers a call that failed with execute the same way, since core exits 1 for both', async () => {
    mockGetInput.mockImplementation(inputs({ 'fail-on-regression': 'false', execute: 'true' }));
    mockExec.mockResolvedValue(1);

    await run();

    expect(mockSetFailed).not.toHaveBeenCalled();
    expect(comment()).toContain('> **This failed check does not block the merge:**');
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('or a call failed when executed'));
  });

  it('refuses other values before running core', async () => {
    mockGetInput.mockImplementation(inputs({ 'fail-on-regression': 'warn' }));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith('fail-on-regression must be true or false, not "warn"');
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('reads what a workflow expression gives, so it can differ by branch or event', () => {
    // fail-on-regression: ${{ github.base_ref == 'main' }} gives the string 'true' or 'false'.
    expect(parseFailOnRegression('true')).toBe(true);
    expect(parseFailOnRegression('false')).toBe(false);
    expect(parseFailOnRegression(' False ')).toBe(false);
    expect(parseFailOnRegression('')).toBe(true);
  });
});
