import * as fs from 'fs';
import * as github from '@actions/github';
import * as core from '@actions/core';
import { COMMENT_MARKER } from '../src/comment';
import { run } from '../src/run';
import { mockGetInput, mockSetFailed, mockSetOutput, mockExec, mockCreateComment, mockUpdateComment, mockListComments, mockPaginate, mockSaveCache } from './helpers/mocks';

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
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' ? '' : name === 'comment-id' ? '' : 'default'));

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
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' ? '' : name === 'comment-id' ? '' : 'default'));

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
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' ? '' : name === 'comment-id' ? '' : 'default'));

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
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' ? '' : name === 'comment-id' ? '' : 'default'));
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
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' ? '' : name === 'comment-id' ? '' : 'default'));
    mockExec.mockRejectedValue(new Error(errorMsg));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith(errorMsg);
  });

  it('fails when something other than an Error is thrown', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' ? '' : name === 'comment-id' ? '' : 'default'));
    mockExec.mockRejectedValue('spawn budget-core ENOENT');

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith('spawn budget-core ENOENT');
  });

  describe('baseline saving options', () => {
    const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
      ({ 'github-token': 'fake-token', 'baseline-path': 'baseline.json', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';

    const event = (ref: string, eventName: string) => {
      Object.defineProperty(github, 'context', {
        value: {
          payload: { repository: { default_branch: 'main' }, before: 'prevsha' },
          repo: { owner: 'test-owner', repo: 'test-repo' },
          sha: 'headsha',
          ref,
          eventName,
          serverUrl: 'https://github.com',
          runId: 987,
        },
        writable: true,
      });
    };

    it('does not save a baseline when save-on excludes the event', async () => {
      event('refs/heads/main', 'schedule');
      mockGetInput.mockImplementation(inputs({ 'save-on': 'push' }));
      mockExec.mockResolvedValue(0);

      await run();

      expect(mockSaveCache).not.toHaveBeenCalled();
    });

    it('saves a baseline on a scheduled run when save-on includes schedule', async () => {
      event('refs/heads/main', 'schedule');
      mockGetInput.mockImplementation(inputs({ 'save-on': 'push,schedule' }));
      mockExec.mockImplementation(async () => {
        fs.writeFileSync('new.json', '{"schema_version":"2.0","functions":[]}');
        return 0;
      });

      await run();

      expect(mockSaveCache).toHaveBeenCalledWith(['.budgetgate/baseline.json'], 'budgetgate-baseline-headsha', undefined, true);
    });

    it('saves a baseline on a branch that matches baseline-branches', async () => {
      event('refs/heads/release/1.2', 'push');
      mockGetInput.mockImplementation(inputs({ 'baseline-branches': 'main,release/*' }));
      mockExec.mockImplementation(async () => {
        fs.writeFileSync('new.json', '{"schema_version":"2.0","functions":[]}');
        return 0;
      });

      await run();

      expect(mockSaveCache).toHaveBeenCalled();
    });

    it('does not save a baseline on a branch that does not match baseline-branches', async () => {
      event('refs/heads/feature/x', 'push');
      mockGetInput.mockImplementation(inputs({ 'baseline-branches': 'main,release/*' }));
      mockExec.mockResolvedValue(0);

      await run();

      expect(mockSaveCache).not.toHaveBeenCalled();
    });

    it('does not save a baseline on a pull request even when save-on and baseline-branches match', async () => {
      event('refs/pull/123/merge', 'pull_request');
      Object.defineProperty(github, 'context', {
        value: { ...(github.context as any), payload: { pull_request: { number: 123, base: { sha: 'basesha' } } } },
        writable: true,
      });
      mockGetInput.mockImplementation(inputs({ 'save-on': 'pull_request', 'baseline-branches': '*' }));
      mockExec.mockImplementation(async () => {
        fs.writeFileSync('new.json', '{"schema_version":"2.0","functions":[]}');
        return 0;
      });

      await run();

      expect(mockSaveCache).not.toHaveBeenCalled();
    });

    it('uses the snapshot attached to a release as the baseline', async () => {
      const snapshot = '{"schema_version":"2.0","functions":[{"name":"f"}]}';
      const getReleaseByTag = jest.fn().mockResolvedValue({
        data: { tag_name: 'v1.2.0', assets: [{ id: 5, name: 'baseline-snapshot.json', size: snapshot.length }] },
      });
      const getReleaseAsset = jest.fn().mockResolvedValue({ data: Buffer.from(snapshot) });
      (github.getOctokit as jest.Mock).mockReturnValue({
        paginate: mockPaginate,
        rest: {
          issues: { createComment: mockCreateComment, updateComment: mockUpdateComment, listComments: mockListComments },
          repos: { getReleaseByTag, getReleaseAsset },
        },
      });
      mockGetInput.mockImplementation(inputs({ 'baseline-release': 'v1.2.0' }));
      mockExec.mockResolvedValue(0);

      await run();

      expect(getReleaseByTag).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', tag: 'v1.2.0' });
      expect(getReleaseAsset).toHaveBeenCalledWith({
        owner: 'test-owner',
        repo: 'test-repo',
        asset_id: 5,
        headers: { accept: 'application/octet-stream' },
      });
      const call = mockExec.mock.calls.find((c) => Array.isArray(c[1]) && c[1][0] === '--baseline');
      expect(call?.[1][1]).toBe('.budgetgate/release-baseline.json');
      expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
        body: expect.stringContaining('Baseline from release v1.2.0'),
      }));
    });

    const mockOctokitForOverride = (permission: string) => {
      const getCollaboratorPermissionLevel = jest.fn().mockResolvedValue({ data: { permission } });
      (github.getOctokit as jest.Mock).mockReturnValue({
        paginate: mockPaginate,
        rest: {
          pulls: { get: jest.fn().mockResolvedValue({ data: { labels: [{ name: 'budget-approved' }] } }) },
          issues: {
            createComment: mockCreateComment,
            updateComment: mockUpdateComment,
            listComments: mockListComments,
            listEvents: jest.fn().mockResolvedValue({
              data: [{ event: 'labeled', label: { name: 'budget-approved' }, actor: { login: 'alice' }, created_at: '2026-12-01T00:00:00Z' }],
            }),
          },
          repos: { getCollaboratorPermissionLevel },
        },
      });
      return getCollaboratorPermissionLevel;
    };

    it('accepts a regression when a writer adds the override label', async () => {
      const getPermission = mockOctokitForOverride('write');
      mockGetInput.mockImplementation(inputs({ 'override-label': 'budget-approved' }));
      mockExec.mockImplementation(async (cmd, args, options) => {
        options?.listeners?.stdout?.(Buffer.from('| f | CPUInstructions | 1000 | 2000 | 1000 | 100.00% | 0.00% | ❌ REGRESSION |'));
        return 1;
      });

      await run();

      expect(getPermission).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', username: 'alice' });
      expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'false');
      expect(mockSetFailed).not.toHaveBeenCalled();
      expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
        body: expect.stringContaining('Accepted via label `budget-approved` by alice'),
      }));
    });

    it('does not accept a regression when no event shows who added the override label', async () => {
      mockOctokitForOverride('write');
      const octokit = (github.getOctokit as jest.Mock)();
      octokit.rest.issues.listEvents.mockResolvedValue({ data: [] });
      mockGetInput.mockImplementation(inputs({ 'override-label': 'budget-approved' }));
      mockExec.mockImplementation(async (cmd, args, options) => {
        options?.listeners?.stdout?.(Buffer.from('| f | CPUInstructions | 1000 | 2000 | 1000 | 100.00% | 0.00% | ❌ REGRESSION |'));
        return 1;
      });

      await run();

      expect(octokit.rest.repos.getCollaboratorPermissionLevel).not.toHaveBeenCalled();
      expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'true');
      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('regression detected'));
    });

    it('does not accept a regression when a reader adds the override label', async () => {
      mockOctokitForOverride('read');
      mockGetInput.mockImplementation(inputs({ 'override-label': 'budget-approved' }));
      mockExec.mockImplementation(async (cmd, args, options) => {
        options?.listeners?.stdout?.(Buffer.from('| f | CPUInstructions | 1000 | 2000 | 1000 | 100.00% | 0.00% | ❌ REGRESSION |'));
        return 1;
      });

      await run();

      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('not accepting the regression'));
      expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'true');
      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('regression detected'));
    });

    it('warns on pull_request_target and blocks execute unless allow-unsafe-event is true', async () => {
      const { checkUnsafeEvent } = require('../src/run');
      const core = require('@actions/core');
      const github = require('@actions/github');
      const origEvent = github.context.eventName;
      github.context.eventName = 'pull_request_target';
      const warnSpy = jest.spyOn(core, 'warning').mockImplementation(() => {});
      const infoSpy = jest.spyOn(core, 'info').mockImplementation(() => {});
      try {
        await checkUnsafeEvent(false, false);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('pull_request_target'));

        await expect(checkUnsafeEvent(true, false)).rejects.toThrow('execute: true is blocked on pull_request_target');

        warnSpy.mockClear();
        await expect(checkUnsafeEvent(true, true)).resolves.toBeUndefined();
        expect(warnSpy).not.toHaveBeenCalled();
        expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('allow-unsafe-event=true'));
      } finally {
        github.context.eventName = origEvent;
        warnSpy.mockRestore();
        infoSpy.mockRestore();
      }
    });

    it('warns on workflow_run and blocks execute unless allow-unsafe-event is true', async () => {
      const { checkUnsafeEvent } = require('../src/run');
      const core = require('@actions/core');
      const github = require('@actions/github');
      const origEvent = github.context.eventName;
      github.context.eventName = 'workflow_run';
      const warnSpy = jest.spyOn(core, 'warning').mockImplementation(() => {});
      try {
        await checkUnsafeEvent(false, false);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('workflow_run'));
        await expect(checkUnsafeEvent(true, false)).rejects.toThrow('execute: true is blocked on workflow_run');
      } finally {
        github.context.eventName = origEvent;
        warnSpy.mockRestore();
      }
    });
  });
});
