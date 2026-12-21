import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import * as exec from '@actions/exec';
import * as github from '@actions/github';
import * as core from '@actions/core';
import { COMMENT_MARKER } from '../src/comment';
import { run, sanitizeAnnotationText } from '../src/run';
import { BOT, mockGetInput, mockSetFailed, mockSetOutput, mockExec, mockDownloadTool, mockCreateComment, mockUpdateComment, mockListComments, mockPaginate, mockSaveCache, placeholderInputs, snapshotOf, fixtureSnapshot } from './helpers/mocks';
import { baselineCachePrefix, measurementScope } from '../src/baseline';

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
    mockGetInput.mockImplementation(placeholderInputs);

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
    mockGetInput.mockImplementation(placeholderInputs);

    mockExec.mockImplementation(async (cmd, args, options) => {
      if (options && options.listeners && options.listeners.stdout) {
        options.listeners.stdout(Buffer.from('| f | CPUInstructions | 1000 | 2000 | 1000 | 100.00% | 0.00% | ❌ REGRESSION |'));
      }
      return 1;
    });

    await run();

    expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'true');
    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringMatching(/regression detected/i));
    expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining('**❌ Budget Gate: Regression detected**: a function costs more than the baseline allows.'),
    }));
  });

  it('fails with a failed-run comment, not a regression, when core cannot compare', async () => {
    mockGetInput.mockImplementation(placeholderInputs);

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
      'Budget Gate: Run failed: soroban-budget-core did not produce a report. soroban-budget-core failed with exit code 2: Error opening baseline: open default: no such file or directory'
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
    mockGetInput.mockImplementation(placeholderInputs);
    mockExec.mockResolvedValue(127);

    await run();

    expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'false');
    expect(mockSetFailed).toHaveBeenCalledWith('Budget Gate: Run failed: soroban-budget-core did not produce a report. soroban-budget-core failed with exit code 127: no error output');
    expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining('exited with code 127'),
    }));
  });

  it('catches and reports thrown errors', async () => {
    const errorMsg = 'Failed to execute binary';
    mockGetInput.mockImplementation(placeholderInputs);
    mockExec.mockRejectedValue(new Error(errorMsg));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith(errorMsg);
  });

  it('fails when something other than an Error is thrown', async () => {
    mockGetInput.mockImplementation(placeholderInputs);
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
      mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
        fs.writeFileSync(snapshotOf(args), '{"schema_version":"2.0","functions":[{"name":"f"}]}');
        return 0;
      });

      await run();

      expect(mockSaveCache).toHaveBeenCalledWith(['.budgetgate/baseline.json'], `${baselineCachePrefix(measurementScope('fixture.json', ''))}headsha`, undefined, true);
    });

    it('saves a baseline on a branch that matches baseline-branches', async () => {
      event('refs/heads/release/1.2', 'push');
      mockGetInput.mockImplementation(inputs({ 'baseline-branches': 'main,release/*' }));
      mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
        fs.writeFileSync(snapshotOf(args), '{"schema_version":"2.0","functions":[{"name":"f"}]}');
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
      mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
        fs.writeFileSync(snapshotOf(args), '{"schema_version":"2.0","functions":[{"name":"f"}]}');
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
      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringMatching(/regression detected/i));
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
      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringMatching(/regression detected/i));
    });

    describe('regression_detected on every failure path (#69)', () => {
      const lastRegressionOutput = () => {
        const calls = mockSetOutput.mock.calls.filter((c) => c[0] === 'regression_detected');
        return calls.length ? calls[calls.length - 1][1] : undefined;
      };

      it('sets regression_detected to false when execute input is invalid', async () => {
        mockGetInput.mockImplementation(inputs({ execute: 'maybe' }));

        await run();

        expect(lastRegressionOutput()).toBe('false');
        expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('execute must be true or false'));
      });

      it('sets regression_detected to false when collapse-report input is invalid', async () => {
        mockGetInput.mockImplementation(inputs({ 'collapse-report': 'sometimes' }));

        await run();

        expect(lastRegressionOutput()).toBe('false');
        expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('collapse-report must be auto, always or never'));
      });

      it('sets regression_detected to false when binary download fails', async () => {
        (os.platform as jest.Mock).mockReturnValue('linux');
        (os.arch as jest.Mock).mockReturnValue('x64');
        mockGetInput.mockImplementation(inputs({ 'binary-path': '', 'binary-version': '0.2.8' }));
        mockDownloadTool.mockRejectedValue(new Error('download network timeout'));

        await run();

        expect(lastRegressionOutput()).toBe('false');
        expect(mockSetFailed).toHaveBeenCalledWith('download network timeout');
      });

      it('sets regression_detected to false when binary checksum verification fails', async () => {
        (os.platform as jest.Mock).mockReturnValue('linux');
        (os.arch as jest.Mock).mockReturnValue('x64');
        mockGetInput.mockImplementation(inputs({ 'binary-path': '', 'binary-version': '0.2.8' }));
        fs.writeFileSync('bad-bin', 'corrupted-bytes');
        fs.writeFileSync('sums', `${crypto.createHash('sha256').update('expected-bytes').digest('hex')}  budget-core-linux-amd64\n`);
        mockDownloadTool.mockImplementation(async (url: string) =>
          url.endsWith('/SHA256SUMS') ? 'sums' : 'bad-bin',
        );

        await run();

        expect(lastRegressionOutput()).toBe('false');
        expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('Checksum mismatch'));
      });

      it('sets regression_detected to false when a committed binary is refused on a PR', async () => {
        (exec.getExecOutput as jest.Mock).mockImplementation(async (_cmd: string, args: string[]) =>
          args[args.length - 1] === './budget-core'
            ? { exitCode: 0, stdout: 'budget-core\n', stderr: '' }
            : { exitCode: 1, stdout: '', stderr: '' },
        );
        mockGetInput.mockImplementation(inputs());

        await run();

        expect(lastRegressionOutput()).toBe('false');
        expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('committed in the repository'));
      });

      it('sets regression_detected to false when core binary is missing (spawn throws)', async () => {
        mockGetInput.mockImplementation(inputs());
        mockExec.mockRejectedValue(new Error('Unable to locate executable file: ./budget-core'));

        await run();

        expect(lastRegressionOutput()).toBe('false');
        expect(mockSetFailed).toHaveBeenCalledWith('Unable to locate executable file: ./budget-core');
      });

      it('sets regression_detected to false when core fails with exit code 2', async () => {
        mockGetInput.mockImplementation(inputs());
        mockExec.mockResolvedValue(2);

        await run();

        expect(lastRegressionOutput()).toBe('false');
        expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('exit code 2'));
      });

      it('sets regression_detected to true when core exits 1', async () => {
        mockGetInput.mockImplementation(inputs());
        mockExec.mockResolvedValue(1);

        await run();

        expect(lastRegressionOutput()).toBe('true');
        expect(mockSetFailed).toHaveBeenCalledWith(expect.stringMatching(/regression detected/i));
      });

      it('keeps regression_detected as true even when posting the PR comment fails or throws afterwards', async () => {
        mockGetInput.mockImplementation(inputs());
        mockCreateComment.mockRejectedValue(new Error('comment 403 forbidden'));
        mockExec.mockResolvedValue(1);

        await run();

        expect(lastRegressionOutput()).toBe('true');
        expect(mockSetFailed).toHaveBeenCalledWith(expect.stringMatching(/regression detected/i));
      });

      it('keeps regression_detected as true when writing history fails on a default-branch push', async () => {
        event('refs/heads/main', 'push');
        (github.getOctokit as jest.Mock).mockReturnValue({
          paginate: mockPaginate,
          rest: {
            repos: { getBranch: jest.fn().mockRejectedValue(new Error('history API down')) },
            git: {},
            issues: {},
          },
        });
        mockGetInput.mockImplementation(inputs({ 'history-branch': 'budgetgate-history' }));
        mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
          fs.writeFileSync(snapshotOf(args), '{"schema_version":"2.0","functions":[{"name":"f","cpu_instructions":1}]}');
          return 1;
        });

        await run();

        expect(lastRegressionOutput()).toBe('true');
        expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('history API down'));
        expect(mockSetFailed).toHaveBeenCalledWith(expect.stringMatching(/regression detected/i));
      });

      it('preserves regression_detected as true even if an unexpected error is thrown after core exited 1', async () => {
        mockGetInput.mockImplementation(inputs({ comment: 'on-change' }));
        // reportChanged calls octokit.paginate without its own try/catch, throwing to outer catch
        // Rejected on every call: the PR history read before it has its own catch.
        mockPaginate.mockRejectedValue(new Error('unexpected pagination crash'));
        mockExec.mockResolvedValue(1);

        await run();

        expect(lastRegressionOutput()).toBe('true');
        expect(mockSetFailed).toHaveBeenCalledWith('unexpected pagination crash');
      });
    });

    describe('workflow annotations (#114)', () => {
      it('makes the one annotation the failure itself, so a run never has two', async () => {
        mockGetInput.mockImplementation(inputs({ annotations: 'true' }));
        mockExec.mockResolvedValue(1);

        await run();

        expect(core.error).toHaveBeenCalledTimes(1);
        expect(mockSetFailed).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
        expect(core.info).toHaveBeenCalledWith('Budget Gate: Regression detected: a function costs more than the baseline allows. See the report in the PR comment or the job summary.');
      });

      it('keeps core stderr out of the annotation of a failed run, but in the log', async () => {
        mockGetInput.mockImplementation(inputs({ annotations: 'true' }));
        mockExec.mockImplementation(async (_bin: string, _args: string[], options: { listeners?: { stderr?: (b: Buffer) => void } }) => {
          options.listeners?.stderr?.(Buffer.from('rpc https://user:pass@rpc.example refused'));
          return 2;
        });

        await run();

        expect(core.error).toHaveBeenCalledTimes(1);
        const [message, props] = (core.error as jest.Mock).mock.calls[0];
        expect(message).toBe('soroban-budget-core failed with exit code 2. Check the job summary or PR comment for details.');
        expect(props).toEqual({ title: 'BudgetGate failed' });
        expect(core.info).toHaveBeenCalledWith(expect.stringContaining('rpc https://user:pass@rpc.example refused'));
        expect(process.exitCode).toBe(1);
      });

      it('is plain core.setFailed with annotations: false', async () => {
        mockGetInput.mockImplementation(inputs({ annotations: 'false' }));
        mockExec.mockResolvedValue(1);

        await run();

        expect(core.error).not.toHaveBeenCalled();
        expect(mockSetFailed).toHaveBeenCalledWith('Budget Gate: Regression detected: a function costs more than the baseline allows. See the report in the PR comment or the job summary.');
      });

      it('annotates the committed fixture file on regression with compared function count', async () => {
        fs.writeFileSync('base.json', '{"schema_version":"2.0","functions":[{"name":"transfer"},{"name":"mint"}]}');
        fs.writeFileSync('new.json', '{"schema_version":"2.0","functions":[{"name":"transfer"},{"name":"mint"}]}');
        fs.writeFileSync('budget-fixture.json', '[]');
        (exec.getExecOutput as jest.Mock).mockImplementation(async (_cmd: string, args: string[]) => {
          if (args[0] === 'ls-files' && args[args.length - 1] === 'budget-fixture.json') {
            return { exitCode: 0, stdout: 'budget/fixture.json\n', stderr: '' };
          }
          return { exitCode: 1, stdout: '', stderr: '' };
        });
        mockGetInput.mockImplementation(inputs({ annotations: 'true',  'baseline-path': 'base.json', 'fixture-path': 'budget-fixture.json' }));
        mockExec.mockResolvedValue(1);

        await run();

        expect(core.error).toHaveBeenCalledTimes(1);
        expect(core.error).toHaveBeenCalledWith(
          'Compared 2 functions: resource cost regression detected. See the PR comment or job summary for the full report.',
          { title: 'BudgetGate regression', file: 'budget/fixture.json' },
        );
      });

      it('omits the file property when the fixture was generated during the job (untracked by git)', async () => {
        fs.writeFileSync('generated-fixture.json', '[]');
        // git ls-files returns exitCode 1 (default in setup.ts) -> untracked file
        mockGetInput.mockImplementation(inputs({ annotations: 'true',  'fixture-path': 'generated-fixture.json' }));
        mockExec.mockResolvedValue(1);

        await run();

        expect(core.error).toHaveBeenCalledTimes(1);
        expect(core.error).toHaveBeenCalledWith(
          expect.stringContaining('resource cost regression detected'),
          { title: 'BudgetGate regression' },
        );
      });

      it('annotates without a file when using new-path or missing fixture', async () => {
        mockGetInput.mockImplementation(inputs({ annotations: 'true',  'fixture-path': '', 'new-path': 'new.json' }));
        mockExec.mockResolvedValue(1);

        await run();

        expect(core.error).toHaveBeenCalledTimes(1);
        expect(core.error).toHaveBeenCalledWith(
          expect.stringContaining('resource cost regression detected'),
          { title: 'BudgetGate regression' },
        );
      });

      it('annotates without core stderr on exit code 2, and emits at most one annotation per run', async () => {
        mockGetInput.mockImplementation(inputs({ annotations: 'true' }));
        mockExec.mockImplementation(async (_cmd, _args, options) => {
          options?.listeners?.stderr?.(Buffer.from('secret-rpc-url-leak'));
          return 2;
        });

        await run();

        expect(core.error).toHaveBeenCalledTimes(1);
        expect(core.error).toHaveBeenCalledWith(
          expect.not.stringContaining('secret-rpc-url-leak'),
          { title: 'BudgetGate failed' },
        );
      });

      it('emits one warning for a missing baseline without repeating itself', async () => {
        mockGetInput.mockImplementation(inputs({ annotations: 'true' }));
        mockExec.mockResolvedValue(0);

        await run();

        const missingWarnings = (core.warning as jest.Mock).mock.calls.filter(([msg]) =>
          String(msg).includes('no cached baseline'),
        );
        expect(missingWarnings).toHaveLength(1);
        expect(core.error).not.toHaveBeenCalled();
      });

      it('does not annotate when annotations input is false', async () => {
        fs.writeFileSync('fixture.json', '[]');
        mockGetInput.mockImplementation(inputs({ annotations: 'false' }));
        mockExec.mockResolvedValue(1);

        await run();

        expect(core.error).not.toHaveBeenCalled();
      });

      it('sanitizes special characters and workflow commands in error messages and file names', async () => {
        const maliciousFile = 'dir/bad\n::error file=pwn.rs::injected.json';
        (exec.getExecOutput as jest.Mock).mockImplementation(async (_cmd: string, args: string[]) => {
          if (args[0] === 'ls-files' && args[args.length - 1] === 'fixture.json') {
            return { exitCode: 0, stdout: `${maliciousFile}\n`, stderr: '' };
          }
          return { exitCode: 1, stdout: '', stderr: '' };
        });
        fs.writeFileSync('fixture.json', '[]');
        mockGetInput.mockImplementation(inputs({ annotations: 'true',  'fixture-path': 'fixture.json' }));
        mockExec.mockResolvedValue(1);

        await run();

        expect(core.error).toHaveBeenCalledTimes(1);
        const [msg, props] = (core.error as jest.Mock).mock.calls[0];
        expect(msg).not.toMatch(/[\r\n\0]/);
        expect(props.file).not.toMatch(/[\r\n\0]/);
        expect(sanitizeAnnotationText('line1\r\n::warning::fake\0end')).toBe('line1 ::warning::fake end');
      });
    });

    describe('collapsible report (#115)', () => {
      // The snapshot core wrote: new.json in --new mode, the measurement's own file in fixture mode (#65).
      const writeMeasured = (text: string) => {
        fs.writeFileSync('new.json', text);
        fs.mkdirSync('.budgetgate', { recursive: true });
        fs.writeFileSync(fixtureSnapshot(), text);
      };
      const makeTable = (fnCount: number, status = '✅ OK') => {
        const rows = [
          '| Function | Metric | Baseline | New | Delta | % Change | % of Cap | Status |',
          '|----------|--------|----------|-----|-------|----------|----------|--------|',
        ];
        const metrics = ['CPUInstructions', 'ReadBytes', 'WriteBytes', 'ReadEntries', 'WriteEntries'];
        for (let i = 0; i < fnCount; i++) {
          for (const m of metrics) {
            rows.push(`| fn_${i} | ${m} | 100 | 100 | 0 | 0.00% | 1.00% | ${status} |`);
          }
        }
        return rows.join('\n');
      };

      it('keeps a 5-function passing report (27 lines) unfolded under auto', async () => {
        const shortReport = makeTable(5);
        writeMeasured(JSON.stringify({
          schema_version: '2.0',
          functions: Array.from({ length: 5 }, (_, i) => ({ name: `fn_${i}`, cpu_instructions: 100 })),
        }));
        mockGetInput.mockImplementation(inputs());
        mockExec.mockImplementation(async (_cmd, _args, options) => {
          options?.listeners?.stdout?.(Buffer.from(shortReport));
          return 0;
        });

        await run();

        const body: string = mockCreateComment.mock.calls[0][0].body;
        expect(body).not.toContain('<summary>Full report');
        expect(body).toContain('| fn_0 | CPUInstructions |');
      });

      it('folds a 20-function passing report (102 lines) in PR comment under auto, keeping status, count, and notes above the fold, and never folds job summary', async () => {
        const report20 = `${makeTable(20)}\n\nThe baseline was measured on testnet, not futurenet, so every function is compared as new.\n\n% of Cap uses the network's per-transaction limits at protocol 22, ledger 500.\n`;
        writeMeasured(JSON.stringify({
          schema_version: '2.0',
          functions: Array.from({ length: 20 }, (_, i) => ({ name: `fn_${i}`, cpu_instructions: 100 })),
        }));
        mockGetInput.mockImplementation(inputs());
        mockExec.mockImplementation(async (_cmd, _args, options) => {
          options?.listeners?.stdout?.(Buffer.from(report20));
          return 0;
        });

        await run();

        const body: string = mockCreateComment.mock.calls[0][0].body;
        const detailsIndex = body.indexOf('<details>\n<summary>Full report (102 lines)</summary>');
        expect(detailsIndex).toBeGreaterThan(0);

        const aboveFold = body.slice(0, detailsIndex);
        expect(aboveFold).toContain('**✅ Budget Gate: Passing**: no regression against the baseline.');
        expect(aboveFold).not.toContain('img.shields.io');
        expect(aboveFold).toContain('Welcome to Budget Gate');
        expect(aboveFold).toContain('The baseline was measured on testnet, not futurenet');
        expect(aboveFold).toContain("% of Cap uses the network's per-transaction limits at protocol 22, ledger 500.");
        expect(aboveFold).toContain('**20 functions compared** — no regression detected.');

        // Blank lines around the table inside <details> so GitHub Markdown renders the table properly
        expect(body).toContain('<details>\n<summary>Full report (102 lines)</summary>\n\n| Function | Metric |');
        expect(body).toContain('\n\n</details>');

        // Job summary is never folded
        const summaryText: string = (core.summary.addRaw as jest.Mock).mock.calls[0][0];
        expect(summaryText).not.toContain('<summary>Full report');
        expect(summaryText).toContain('| fn_19 | WriteEntries |');
      });

      it('does not fold a long failing report (50 functions) under auto', async () => {
        const report50 = makeTable(50, '❌ REGRESSION');
        mockGetInput.mockImplementation(inputs());
        mockExec.mockImplementation(async (_cmd, _args, options) => {
          options?.listeners?.stdout?.(Buffer.from(report50));
          return 1;
        });

        await run();

        expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
          body: expect.not.stringContaining('<summary>Full report'),
        }));
      });

      it('keeps failed execution notes and table visible above the fold even when collapse-report is always', async () => {
        const execFailOutput = [
          makeTable(2),
          '',
          'Executed on testnet after measuring, in fixture order:',
          '',
          '| Function | Execution |',
          '|----------|-----------|',
          '| fn_0 | ❌ FAILED: HostError: Error(Contract, #1) (tx `abc`) |',
          '',
          'A call that simulates but fails when it runs usually has a footprint or resource estimate that is wrong for the ledger state it runs on.',
        ].join('\n');
        writeMeasured(JSON.stringify({
          schema_version: '2.0',
          functions: [{ name: 'fn_0', cpu_instructions: 100 }, { name: 'fn_1', cpu_instructions: 100 }],
        }));
        mockGetInput.mockImplementation(inputs({ 'collapse-report': 'always', execute: 'true' }));
        mockExec.mockImplementation(async (_cmd, _args, options) => {
          options?.listeners?.stdout?.(Buffer.from(execFailOutput));
          return 1;
        });

        await run();

        const body: string = mockCreateComment.mock.calls[0][0].body;
        const detailsIndex = body.indexOf('<details>\n<summary>Full report (12 lines)</summary>');
        expect(detailsIndex).toBeGreaterThan(0);
        const aboveFold = body.slice(0, detailsIndex);
        expect(aboveFold).toContain('❌ FAILED: HostError');
        expect(aboveFold).toContain('A call that simulates but fails when it runs');
        expect(aboveFold).toContain('**2 functions compared** — regression or failed execution detected.');
      });

      it('never folds when collapse-report is never', async () => {
        const report20 = makeTable(20);
        mockGetInput.mockImplementation(inputs({ 'collapse-report': 'never' }));
        mockExec.mockImplementation(async (_cmd, _args, options) => {
          options?.listeners?.stdout?.(Buffer.from(report20));
          return 0;
        });

        await run();

        expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
          body: expect.not.stringContaining('<summary>Full report'),
        }));
      });

      it('transitions an existing PR comment cleanly from folded to open on regression, and back to folded on fix', async () => {
        const report20Pass = makeTable(20, '✅ OK');
        const report20Fail = makeTable(20, '❌ REGRESSION');
        writeMeasured(JSON.stringify({
          schema_version: '2.0',
          functions: Array.from({ length: 20 }, (_, i) => ({ name: `fn_${i}`, cpu_instructions: 100 })),
        }));
        mockGetInput.mockImplementation(inputs());

        // 1. Passing run -> creates folded comment
        mockExec.mockImplementationOnce(async (_cmd, _args, options) => {
          options?.listeners?.stdout?.(Buffer.from(report20Pass));
          return 0;
        });
        await run();
        const firstBody: string = mockCreateComment.mock.calls[0][0].body;
        expect(firstBody).toContain('<summary>Full report (102 lines)</summary>');

        // 2. Failing run -> updates same comment to open (unfolded)
        mockPaginate.mockResolvedValue([{ id: 77, user: BOT, body: firstBody }]);
        mockExec.mockImplementationOnce(async (_cmd, _args, options) => {
          options?.listeners?.stdout?.(Buffer.from(report20Fail));
          return 1;
        });
        await run();
        const secondBody: string = mockUpdateComment.mock.calls[mockUpdateComment.mock.calls.length - 1][0].body;
        expect(secondBody).not.toContain('<summary>Full report');
        expect(secondBody).toContain('❌ REGRESSION');

        // 3. Passing run again -> updates same comment back to folded
        mockPaginate.mockResolvedValue([{ id: 77, user: BOT, body: secondBody }]);
        mockExec.mockImplementationOnce(async (_cmd, _args, options) => {
          options?.listeners?.stdout?.(Buffer.from(report20Pass));
          return 0;
        });
        await run();
        const thirdBody: string = mockUpdateComment.mock.calls[mockUpdateComment.mock.calls.length - 1][0].body;
        expect(thirdBody).toContain('<summary>Full report (102 lines)</summary>');
        expect(thirdBody).toContain('**20 functions compared** — no regression detected.');
      });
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
