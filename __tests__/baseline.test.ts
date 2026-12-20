import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import { BASELINE_CACHE_PATH, BASELINE_CACHE_PREFIX, BASE_BASELINE_PATH } from '../src/baseline';
import { run } from '../src/run';
import { mockGetInput, mockSetFailed, mockExec, mockCreateComment, mockUpdateComment, mockListComments, mockPaginate, mockRestoreCache, mockSaveCache } from './helpers/mocks';

describe('soroban-budget-action', () => {
  describe('baseline', () => {
    const EMPTY = '{"schema_version":"2.0","functions":[]}';
    const baselineArg = () => {
      const call = mockExec.mock.calls.find((c) => Array.isArray(c[1]) && c[1][0] === '--baseline');
      return call ? call[1][1] : undefined;
    };
    const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
      ({ 'github-token': 'fake-token', 'baseline-path': 'baseline.json', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
    // restoreCached makes the cache restore an entry: it writes the snapshot, as @actions/cache does.
    const restoreCached = (key: string) => mockRestoreCache.mockImplementation(async () => {
      fs.mkdirSync('.budgetgate', { recursive: true });
      fs.writeFileSync(BASELINE_CACHE_PATH, '{"schema_version":"2.0","functions":[{"name":"f","cpu_instructions":1}]}');
      return key;
    });

    it('uses the baseline file when it exists, without touching the cache', async () => {
      fs.writeFileSync('baseline.json', EMPTY);
      mockGetInput.mockImplementation(inputs());
      mockExec.mockResolvedValue(0);

      await run();

      expect(baselineArg()).toBe('baseline.json');
      expect(mockRestoreCache).not.toHaveBeenCalled();
    });

    it('caches the baseline at a path with forward slashes, so Linux and Windows runners share it', () => {
      expect(BASELINE_CACHE_PATH).toBe('.budgetgate/baseline.json');
    });

    it('restores the cached baseline for the PR base commit when there is no file', async () => {
      mockGetInput.mockImplementation(inputs());
      restoreCached(`${BASELINE_CACHE_PREFIX}basesha`);
      mockExec.mockResolvedValue(0);

      await run();

      expect(mockRestoreCache).toHaveBeenCalledWith([BASELINE_CACHE_PATH], `${BASELINE_CACHE_PREFIX}basesha`, [BASELINE_CACHE_PREFIX], undefined, true);
      expect(baselineArg()).toBe(BASELINE_CACHE_PATH);
      expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({ body: expect.not.stringContaining('No baseline found') }));
    });

    it('notes when the restored baseline is from another commit than the base', async () => {
      mockGetInput.mockImplementation(inputs());
      restoreCached(`${BASELINE_CACHE_PREFIX}0123456789abcdef`);
      mockExec.mockResolvedValue(0);

      await run();

      expect(baselineArg()).toBe(BASELINE_CACHE_PATH);
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining(`comparing against ${BASELINE_CACHE_PREFIX}0123456789abcdef`));
      expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
        body: expect.stringContaining('**Baseline from another commit:** nothing was cached for the base commit (`basesha`), so this compares against the newest cached baseline (`0123456`)'),
      }));
    });

    it('falls back to an empty baseline with a visible note when nothing is cached', async () => {
      mockGetInput.mockImplementation(inputs());
      mockExec.mockResolvedValue(0);

      await run();

      expect(baselineArg()).toBe(BASELINE_CACHE_PATH);
      expect(fs.readFileSync(BASELINE_CACHE_PATH, 'utf8').trim()).toBe(EMPTY);
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('no cached baseline'));
      expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining('No baseline found') }));
    });

    it('falls back to an empty baseline when the cache service fails', async () => {
      mockGetInput.mockImplementation(inputs());
      mockRestoreCache.mockRejectedValue(new Error('cache service unavailable'));
      mockExec.mockResolvedValue(0);

      await run();

      expect(baselineArg()).toBe(BASELINE_CACHE_PATH);
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('cache service unavailable'));
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    describe('committed files on a pull request', () => {
      let getContent: jest.Mock;
      // git ls-files reports these files as committed, under the given repository paths.
      const committed = (files: Record<string, string>) => {
        (exec.getExecOutput as jest.Mock).mockImplementation(async (_cmd: string, args: string[]) => {
          const file = args[args.length - 1];
          return file in files ? { exitCode: 0, stdout: `${files[file]}\n`, stderr: '' } : { exitCode: 1, stdout: '', stderr: '' };
        });
      };

      beforeEach(() => {
        getContent = jest.fn();
        (github.getOctokit as jest.Mock).mockReturnValue({
          paginate: mockPaginate,
          rest: { issues: { createComment: mockCreateComment, updateComment: mockUpdateComment, listComments: mockListComments }, repos: { getContent } },
        });
        mockGetInput.mockImplementation(inputs({ 'baseline-path': 'budget/baseline.json' }));
        fs.mkdirSync('budget');
        mockExec.mockResolvedValue(0);
      });

      it('uses the base commit\'s copy of a committed baseline', async () => {
        fs.writeFileSync('budget/baseline.json', EMPTY);
        committed({ 'budget/baseline.json': 'budget/baseline.json' });
        getContent.mockResolvedValue({ data: EMPTY });

        await run();

        expect(getContent).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', path: 'budget/baseline.json', ref: 'basesha', mediaType: { format: 'raw' } });
        expect(baselineArg()).toBe(BASE_BASELINE_PATH);
        expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({ body: expect.not.stringContaining('This pull request changes') }));
      });

      it('compares against the base copy, with a note, when the pull request edits the baseline', async () => {
        const inflated = '{"schema_version":"2.0","functions":[{"name":"f","cpu_instructions":999999999}]}';
        fs.writeFileSync('budget/baseline.json', inflated);
        committed({ 'budget/baseline.json': 'budget/baseline.json' });
        getContent.mockResolvedValue({ data: EMPTY });

        await run();

        expect(baselineArg()).toBe(BASE_BASELINE_PATH);
        expect(fs.readFileSync(BASE_BASELINE_PATH, 'utf8')).toBe(EMPTY);
        expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining('**This pull request changes `budget/baseline.json`.**') }));
      });

      it('ignores a baseline the pull request adds and uses the cache', async () => {
        fs.writeFileSync('budget/baseline.json', EMPTY);
        committed({ 'budget/baseline.json': 'budget/baseline.json' });
        getContent.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
        restoreCached(`${BASELINE_CACHE_PREFIX}basesha`);

        await run();

        expect(baselineArg()).toBe(BASELINE_CACHE_PATH);
        expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining('**This pull request adds `budget/baseline.json`.**') }));
      });

      it('fails rather than use the pull request\'s copy when the base copy cannot be read', async () => {
        fs.writeFileSync('budget/baseline.json', EMPTY);
        committed({ 'budget/baseline.json': 'budget/baseline.json' });
        getContent.mockRejectedValue(Object.assign(new Error('Server Error'), { status: 500 }));

        await run();

        expect(mockSetFailed).toHaveBeenCalledWith('Server Error');
        expect(baselineArg()).toBeUndefined();
      });

      it('uses a baseline file an earlier step wrote (not committed) as it is', async () => {
        fs.writeFileSync('budget/baseline.json', EMPTY);

        await run();

        expect(getContent).not.toHaveBeenCalled();
        expect(baselineArg()).toBe('budget/baseline.json');
      });

      it('refuses a committed core binary', async () => {
        committed({ './budget-core': 'budget-core' });

        await run();

        expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('The core binary ./budget-core is committed in the repository'));
        expect(mockExec).not.toHaveBeenCalled();
      });

      it('refuses a committed new snapshot in new-path mode', async () => {
        mockGetInput.mockImplementation(inputs({ 'fixture-path': '', 'new-path': 'budget/new.json' }));
        committed({ 'budget/new.json': 'budget/new.json' });
        // A committed file is on disk too; the Action checks that the snapshot exists first (#68).
        fs.mkdirSync('budget', { recursive: true });
        fs.writeFileSync('budget/new.json', EMPTY);

        await run();

        expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('The new snapshot budget/new.json is committed in the repository'));
        expect(mockExec).not.toHaveBeenCalled();
      });

      it('trusts committed files on a push, where the code is merged', async () => {
        Object.defineProperty(github, 'context', {
          value: { payload: { repository: { default_branch: 'main' }, before: 'prevsha' }, repo: { owner: 'test-owner', repo: 'test-repo' }, sha: 'headsha', ref: 'refs/heads/feature' },
          writable: true,
        });
        fs.writeFileSync('budget/baseline.json', EMPTY);
        committed({ 'budget/baseline.json': 'budget/baseline.json', './budget-core': 'budget-core' });

        await run();

        expect(getContent).not.toHaveBeenCalled();
        expect(baselineArg()).toBe('budget/baseline.json');
        expect(mockSetFailed).not.toHaveBeenCalled();
      });
    });

    it('uses the merge group base commit and never saves a baseline on merge_group even when save-on names it', async () => {
      // Real merge_group webhook shape: base_sha is the group's parent commit and there is no pull_request.
      Object.defineProperty(github, 'context', {
        value: {
          payload: {
            merge_group: {
              head_sha: 'mergehead',
              head_ref: 'refs/heads/gh-readonly-queue/main/pr-7-abc',
              base_sha: 'groupbasesha',
              base_ref: 'refs/heads/main',
              head_commit: { id: 'mergehead' },
            },
            repository: { default_branch: 'main' },
          },
          repo: { owner: 'test-owner', repo: 'test-repo' },
          sha: 'mergehead',
          ref: 'refs/heads/gh-readonly-queue/main/pr-7-abc',
          eventName: 'merge_group',
          serverUrl: 'https://github.com',
          runId: 987,
        },
        writable: true,
      });
      mockGetInput.mockImplementation(inputs({
        'save-on': 'merge_group',
        'baseline-branches': '*',
        'history-branch': 'budgetgate-history',
      }));
      mockRestoreCache.mockResolvedValue(`${BASELINE_CACHE_PREFIX}groupbasesha`);
      mockExec.mockImplementation(async (cmd, args, options) => {
        fs.writeFileSync('new.json', EMPTY);
        options?.listeners?.stdout?.(Buffer.from('merge group report'));
        return 0;
      });

      await run();

      expect(mockRestoreCache).toHaveBeenCalledWith([BASELINE_CACHE_PATH], `${BASELINE_CACHE_PREFIX}groupbasesha`, [BASELINE_CACHE_PREFIX], undefined, true);
      expect(baselineArg()).toBe(BASELINE_CACHE_PATH);
      expect(mockSaveCache).not.toHaveBeenCalled();
      expect(mockCreateComment).not.toHaveBeenCalled();
      expect(core.summary.addRaw).toHaveBeenCalledWith(expect.stringContaining('merge group report'));
    });

    describe('on a push', () => {
      const push = (ref: string) => {
        Object.defineProperty(github, 'context', {
          value: {
            payload: { repository: { default_branch: 'trunk' }, before: 'prevsha' },
            repo: { owner: 'test-owner', repo: 'test-repo' },
            sha: 'headsha',
            ref,
          },
          writable: true,
        });
      };

      it.each([
        ['no regression', 0],
        ['a regression (merged code is the new reference)', 1],
      ])('saves the new snapshot to the default branch cache after %s', async (_label, exitCode) => {
        push('refs/heads/trunk');
        mockGetInput.mockImplementation(inputs());
        mockExec.mockImplementation(async () => {
          fs.writeFileSync('new.json', '{"schema_version":"2.0","functions":[{"name":"f"}]}');
          return exitCode;
        });

        await run();

        expect(mockSaveCache).toHaveBeenCalledWith([BASELINE_CACHE_PATH], `${BASELINE_CACHE_PREFIX}headsha`, undefined, true);
        expect(fs.readFileSync(BASELINE_CACHE_PATH, 'utf8')).toContain('"name":"f"');
      });

      it('restores using the previous commit of the push', async () => {
        push('refs/heads/trunk');
        mockGetInput.mockImplementation(inputs());
        mockExec.mockResolvedValue(0);

        await run();

        expect(mockRestoreCache).toHaveBeenCalledWith([BASELINE_CACHE_PATH], `${BASELINE_CACHE_PREFIX}prevsha`, [BASELINE_CACHE_PREFIX], undefined, true);
      });

      it('does not save on another branch', async () => {
        push('refs/heads/feature');
        mockGetInput.mockImplementation(inputs());
        mockExec.mockResolvedValue(0);

        await run();

        expect(mockSaveCache).not.toHaveBeenCalled();
      });

      it('does not save when core fails', async () => {
        push('refs/heads/trunk');
        mockGetInput.mockImplementation(inputs());
        mockExec.mockResolvedValue(2);

        await run();

        expect(mockSaveCache).not.toHaveBeenCalled();
      });

      it('only warns when saving fails', async () => {
        push('refs/heads/trunk');
        mockGetInput.mockImplementation(inputs());
        mockSaveCache.mockRejectedValue(new Error('reserve failed'));
        mockExec.mockImplementation(async () => {
          // One function: a snapshot with none is not saved at all (#199).
          fs.writeFileSync('new.json', '{"schema_version":"2.0","functions":[{"name":"f"}]}');
          return 0;
        });

        await run();

        expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('reserve failed'));
        expect(mockSetFailed).not.toHaveBeenCalled();
      });
    });
  });
});
