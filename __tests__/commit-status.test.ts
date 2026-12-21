import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import { commitStatusDescription, commitStatusState } from '../src/commit-status';
import { run } from '../src/run';
import { mockExec, mockGetInput, mockSetFailed } from './helpers/mocks';

// With status-context set, the result is written as a commit status that other tools can read (#206).
describe('commit status', () => {
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'ghs_workflowtoken', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  const warnings = () => (core.warning as jest.Mock).mock.calls.map(([m]) => String(m));
  let createStatus: jest.Mock;

  beforeEach(() => {
    createStatus = jest.fn().mockResolvedValue({});
    const base = (github.getOctokit as jest.Mock)();
    (github.getOctokit as jest.Mock).mockReturnValue({ ...base, rest: { ...base.rest, repos: { ...base.rest.repos, createCommitStatus: createStatus } } });
  });

  const coreWrites = (functionsMeasured: number, exitCode: number, stderr = '') => {
    mockExec.mockImplementation(async (_cmd: string, args: string[], options?: { listeners?: { stderr?: (b: Buffer) => void } }) => {
      if (exitCode !== 2) {
        const flag = args.includes('--output-json') ? '--output-json' : '--new';
        const out = args[args.indexOf(flag) + 1]!;
        fs.writeFileSync(out, JSON.stringify({ schema_version: '2.0', functions: Array.from({ length: functionsMeasured }, (_, i) => ({ name: `f${i}` })) }));
      }
      if (stderr) options?.listeners?.stderr?.(Buffer.from(stderr));
      return exitCode;
    });
  };

  it('is off by default', async () => {
    mockGetInput.mockImplementation(inputs());
    coreWrites(1, 0);

    await run();

    expect(createStatus).not.toHaveBeenCalled();
  });

  it('writes success with the result and function count for a pass', async () => {
    Object.defineProperty(github, 'context', { value: { ...github.context, payload: { pull_request: { number: 123, base: { sha: 'basesha' }, head: { sha: 'prheadsha' } } } }, writable: true });
    mockGetInput.mockImplementation(inputs({ 'status-context': 'budget-gate' }));
    coreWrites(3, 0);

    await run();

    expect(createStatus).toHaveBeenCalledWith({
      owner: 'test-owner',
      repo: 'test-repo',
      sha: 'prheadsha',
      state: 'success',
      context: 'budget-gate',
      description: 'Passing: 3 functions measured',
      target_url: 'https://github.com/test-owner/test-repo/actions/runs/987',
    });
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('writes failure for a regression', async () => {
    mockGetInput.mockImplementation(inputs({ 'status-context': 'budget-gate' }));
    coreWrites(2, 1);

    await run();

    expect(createStatus).toHaveBeenCalledWith(expect.objectContaining({ sha: 'headsha', state: 'failure', description: 'Regression detected: 2 functions measured' }));
  });

  it('writes error for a failed run and uses the pushed commit on a push', async () => {
    Object.defineProperty(github, 'context', { value: { ...github.context, eventName: 'push', ref: 'refs/heads/main', sha: 'pushsha', payload: { repository: { default_branch: 'main' } } }, writable: true });
    mockGetInput.mockImplementation(inputs({ 'status-context': 'budget-gate' }));
    coreWrites(0, 2, 'RPC failed');

    await run();

    expect(createStatus).toHaveBeenCalledWith(expect.objectContaining({ sha: 'pushsha', state: 'error', description: 'Run failed: no snapshot written' }));
  });

  it('turns a missing statuses: write permission into a warning', async () => {
    mockGetInput.mockImplementation(inputs({ 'status-context': 'budget-gate' }));
    coreWrites(1, 0);
    createStatus.mockRejectedValue(Object.assign(new Error('Resource not accessible by integration'), { status: 403 }));

    await run();

    const message = warnings().find((w) => w.startsWith('Could not write commit status budget-gate'))!;
    expect(message).toContain('`statuses: write`');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('maps statuses and descriptions', () => {
    expect(commitStatusState('passing')).toBe('success');
    expect(commitStatusState('regression')).toBe('failure');
    expect(commitStatusState('check-failed')).toBe('failure');
    expect(commitStatusState('run-failed')).toBe('error');
    expect(commitStatusDescription('passing', 1)).toBe('Passing: 1 function measured');
    expect(commitStatusDescription('run-failed', undefined)).toBe('Run failed: no snapshot written');
  });
});
