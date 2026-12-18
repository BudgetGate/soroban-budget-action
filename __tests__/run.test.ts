import * as fs from 'fs';
import { COMMENT_MARKER } from '../src/comment';
import { run } from '../src/run';
import * as github from '@actions/github';
import { mockGetInput, mockSetFailed, mockSetOutput, mockExec, mockCreateComment, mockSaveCache } from './helpers/mocks';

describe('soroban-budget-action', () => {
  it('runs the binary successfully and posts a comment with no regression', async () => {
    fs.writeFileSync('base.json', '{"schema_version":"2.0","functions":[]}');
    mockGetInput.mockImplementation((name: string) => {
      switch (name) {
        case 'github-token': return 'fake-token';
        case 'baseline-path': return 'base.json';
        case 'new-path': return 'new.json';
        case 'binary-path': return './budget-core';
        default: return '';
      }
    });

    // Simulate exec writing to stdout and exiting with 0
    mockExec.mockImplementation(async (cmd, args, options) => {
      if (options && options.listeners && options.listeners.stdout) {
        options.listeners.stdout(Buffer.from('All good, no regression.'));
      }
      return 0;
    });

    await run();

    expect(mockExec).toHaveBeenCalledWith(
      './budget-core',
      ['--baseline', 'base.json', '--new', 'new.json'],
      expect.any(Object)
    );
    expect(mockCreateComment).toHaveBeenCalledWith({
      owner: 'test-owner',
      repo: 'test-repo',
      issue_number: 123,
      body: expect.stringContaining('All good, no regression.'),
    });
    expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'false');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('does not treat report text as a regression when core exits 0', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));

    mockExec.mockImplementation(async (cmd, args, options) => {
      if (options && options.listeners && options.listeners.stdout) {
        options.listeners.stdout(Buffer.from('| f | CPUInstructions | 1000 | 1000 | 0 | 0.00% | n/a | ❌ REGRESSION |'));
      }
      return 0;
    });

    await run();

    expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'false');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('reports a regression when core exits 1 and comments on the PR', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));

    mockExec.mockImplementation(async (cmd, args, options) => {
      if (options && options.listeners && options.listeners.stdout) {
        options.listeners.stdout(Buffer.from('| f | CPUInstructions | 1000 | 2000 | 1000 | 100.00% | 0.00% | ❌ REGRESSION |'));
      }
      return 1;
    });

    await run();

    expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'true');
    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('regression detected'));
    expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining('Regression%20Detected'),
    }));
  });

  it('fails with a failed-run comment, not a regression, when core cannot compare', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));

    // Core exits 2 on usage and runtime errors, with the reason on stderr and nothing on stdout.
    mockExec.mockImplementation(async (cmd, args, options) => {
      if (options && options.listeners && options.listeners.stderr) {
        options.listeners.stderr(Buffer.from('Error opening baseline: open default: no such file or directory\n'));
      }
      return 2;
    });

    await run();

    expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'false');
    expect(mockSetFailed).toHaveBeenCalledWith(
      'soroban-budget-core failed with exit code 2: Error opening baseline: open default: no such file or directory'
    );
    expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
      issue_number: 123,
      body: expect.stringContaining('**The latest run failed:** soroban-budget-core exited with code 2'),
    }));
    const body: string = mockCreateComment.mock.calls[0][0].body;
    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
    expect(body).toContain('[workflow run](https://github.com/test-owner/test-repo/actions/runs/987)');
    expect(body).not.toContain('Regression');
    // Core's stderr stays in the run log; it can include the RPC URL.
    expect(body).not.toContain('Error opening baseline');
  });

  it('treats any other exit code as a failure, not a regression', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
    mockExec.mockResolvedValue(127);

    await run();

    expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'false');
    expect(mockSetFailed).toHaveBeenCalledWith('soroban-budget-core failed with exit code 127: no error output');
    expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining('exited with code 127'),
    }));
  });

  it('catches and reports thrown errors', async () => {
    const errorMsg = 'Failed to execute binary';
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
    mockExec.mockRejectedValue(new Error(errorMsg));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith(errorMsg);
  });

  it('fails when something other than an Error is thrown', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
    mockExec.mockRejectedValue('spawn budget-core ENOENT');

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith('spawn budget-core ENOENT');
  });

  it('does not save a baseline on a merge queue run', async () => {
    Object.defineProperty(github, 'context', {
      value: {
        payload: { repository: { default_branch: 'main' } },
        repo: { owner: 'test-owner', repo: 'test-repo' },
        sha: 'headsha',
        ref: 'refs/heads/main',
        eventName: 'merge_group',
      },
      writable: true,
    });
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
    mockExec.mockImplementation(async () => {
      fs.writeFileSync('new.json', '{"schema_version":"2.0","functions":[]}');
      return 0;
    });

    await run();

    expect(mockSaveCache).not.toHaveBeenCalled();
  });
});
