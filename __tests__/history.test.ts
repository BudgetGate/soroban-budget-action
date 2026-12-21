import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import { BADGE_FILE, HISTORY_FILE, HISTORY_LIMIT, HISTORY_MAX_LIMIT, parseHistoryLimit, TREND_FILE, validateHistoryFile } from '../src/history';
import { run } from '../src/run';
import { mockGetInput, mockSetFailed, mockExec, mockPaginate, snapshotOf } from './helpers/mocks';

describe('soroban-budget-action', () => {
  describe('history', () => {
    // An earlier history entry: the history check (#199) needs schema_version and a functions array.
    const snap = (commit_sha: string) => ({ schema_version: '2.0', commit_sha, functions: [] });
    const NEW_SNAPSHOT = { schema_version: '2.0', commit_sha: 'headsha', functions: [{ name: 'f', cpu_instructions: 42 }] };
    // An earlier snapshot in the history; the history only holds snapshots (#199).
    const entry = (sha: string) => ({ schema_version: '2.0', commit_sha: sha, functions: [] });
    const notFound = Object.assign(new Error('Not Found'), { status: 404 });
    let repos: Record<string, jest.Mock>;
    let git: Record<string, jest.Mock>;

    const push = (ref: string) => {
      Object.defineProperty(github, 'context', {
        value: {
          payload: { repository: { default_branch: 'main' }, before: 'prevsha' },
          repo: { owner: 'test-owner', repo: 'test-repo' },
          sha: 'headsha',
          ref,
        },
        writable: true,
      });
    };
    const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
      ({ 'github-token': 'fake-token', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', 'history-branch': 'budgetgate-history', ...overrides } as Record<string, string>)[name] ?? '';
    const existingHistory = (snapshots: unknown[]) => ({
      data: { type: 'file', sha: 'filesha', content: Buffer.from(JSON.stringify({ snapshots })).toString('base64') },
    });
    const tree = (call = 0): Array<{ path: string; content: string }> => git.createTree.mock.calls[call][0].tree;
    const writtenSnapshots = (call = 0): unknown[] => {
      const entry = tree(call).find((item) => item.path === HISTORY_FILE);
      return JSON.parse(entry!.content).snapshots;
    };

    beforeEach(() => {
      push('refs/heads/main');
      // A baseline file, so these runs only write the history; reading it for a baseline is tested
      // in history-baseline.test.ts.
      fs.writeFileSync('baseline.json', '{"schema_version":"2.0","functions":[]}');
      mockGetInput.mockImplementation(inputs());
      mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
        fs.writeFileSync(snapshotOf(args), JSON.stringify(NEW_SNAPSHOT));
        return 0;
      });
      repos = {
        getBranch: jest.fn().mockResolvedValue({ data: { commit: { sha: 'parentsha', commit: { tree: { sha: 'basetree' } } } } }),
        getContent: jest.fn(),
      };
      git = {
        createTree: jest.fn().mockResolvedValue({ data: { sha: 'treesha' } }),
        createCommit: jest.fn().mockResolvedValue({ data: { sha: 'commitsha' } }),
        createRef: jest.fn().mockResolvedValue({ data: {} }),
        updateRef: jest.fn().mockResolvedValue({ data: {} }),
      };
      (github.getOctokit as jest.Mock).mockReturnValue({ paginate: mockPaginate, rest: { repos, git, issues: {} } });
    });

    it('creates the history branch with no parent commit when it does not exist', async () => {
      repos.getBranch.mockRejectedValue(notFound);

      await run();

      expect(tree()).toEqual([expect.objectContaining({ path: HISTORY_FILE, mode: '100644', type: 'blob' })]);
      expect(writtenSnapshots()).toEqual([NEW_SNAPSHOT]);
      expect(git.createCommit).toHaveBeenCalledWith(expect.objectContaining({ tree: 'treesha', parents: [], message: 'Add Budget Gate snapshot for headsha' }));
      expect(git.createRef).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', ref: 'refs/heads/budgetgate-history', sha: 'commitsha' });
      expect(git.updateRef).not.toHaveBeenCalled();
    });

    it('appends to the existing history and updates the branch head', async () => {
      repos.getContent.mockResolvedValue(existingHistory([entry('a'), entry('b')]));

      await run();

      expect(repos.getContent).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', path: HISTORY_FILE, ref: 'budgetgate-history' });
      expect(git.createTree).toHaveBeenCalledWith(expect.objectContaining({ base_tree: 'basetree' }));
      expect(writtenSnapshots()).toEqual([entry('a'), entry('b'), NEW_SNAPSHOT]);
      expect(git.createCommit).toHaveBeenCalledWith(expect.objectContaining({ parents: ['parentsha'], tree: 'treesha' }));
      expect(git.updateRef).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', ref: 'heads/budgetgate-history', sha: 'commitsha', force: false });
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it('converts an indented history to one snapshot per line on the next write (#193)', async () => {
      const indented = `${JSON.stringify({ snapshots: [entry('a'), entry('b')] }, null, 2)}\n`;
      repos.getContent.mockResolvedValue({ data: { type: 'file', sha: 'filesha', content: Buffer.from(indented).toString('base64') } });

      await run();

      const written = tree().find((item) => item.path === HISTORY_FILE)!.content;
      expect(written).toBe(`{"snapshots":[\n${JSON.stringify(entry('a'))},\n${JSON.stringify(entry('b'))},\n${JSON.stringify(NEW_SNAPSHOT)}\n]}\n`);
    });

    it('creates a new history in the compact format', async () => {
      repos.getBranch.mockRejectedValue(notFound);

      await run();

      expect(git.createTree.mock.calls[0][0].tree[0].content).toBe(`{"snapshots":[\n${JSON.stringify(NEW_SNAPSHOT)}\n]}\n`);
    });

    it('reads a history over 1 MB through the blob API', async () => {
      // The Contents API answers files over 1 MB with an empty content and encoding "none".
      repos.getContent.mockResolvedValue({ data: { type: 'file', sha: 'filesha', size: 1_500_000, encoding: 'none', content: '' } });
      git.getBlob = jest.fn().mockResolvedValue({ data: { content: Buffer.from(JSON.stringify({ snapshots: [entry('a')] })).toString('base64') } });

      await run();

      expect(git.getBlob).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', file_sha: 'filesha' });
      expect(writtenSnapshots()).toEqual([entry('a'), NEW_SNAPSHOT]);
      expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining(HISTORY_FILE));
    });

    it('reads the history again and retries when another run wrote it first', async () => {
      repos.getContent
        .mockResolvedValueOnce(existingHistory([entry('a')]))
        .mockResolvedValueOnce({ data: { type: 'file', sha: 'newersha', content: Buffer.from(JSON.stringify({ snapshots: [entry('a'), entry('b')] })).toString('base64') } });
      git.createCommit
        .mockResolvedValueOnce({ data: { sha: 'commit1' } })
        .mockResolvedValueOnce({ data: { sha: 'commit2' } });
      git.updateRef
        .mockRejectedValueOnce(Object.assign(new Error('Update is not a fast forward'), { status: 422 }))
        .mockResolvedValueOnce({ data: {} });

      await run();

      expect(git.updateRef).toHaveBeenCalledTimes(2);
      expect(git.updateRef).toHaveBeenLastCalledWith({ owner: 'test-owner', repo: 'test-repo', ref: 'heads/budgetgate-history', sha: 'commit2', force: false });
      expect(writtenSnapshots(1)).toEqual([entry('a'), entry('b'), NEW_SNAPSHOT]);
      expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining(HISTORY_FILE));
    });

    it('gives up with a warning after three conflicting writes', async () => {
      repos.getContent.mockResolvedValue(existingHistory([]));
      git.updateRef.mockRejectedValue(Object.assign(new Error('Conflict'), { status: 409 }));

      await run();

      expect(git.updateRef).toHaveBeenCalledTimes(3);
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Conflict'));
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it(`keeps only the last ${HISTORY_LIMIT} snapshots`, async () => {
      const full = Array.from({ length: HISTORY_LIMIT }, (_, i) => (entry(`c${i}`)));
      repos.getContent.mockResolvedValue(existingHistory(full));

      await run();

      const written = writtenSnapshots();
      expect(written).toHaveLength(HISTORY_LIMIT);
      expect(written[0]).toEqual(entry('c1'));
      expect(written[HISTORY_LIMIT - 1]).toEqual(NEW_SNAPSHOT);
    });

    it('creates the file on an existing branch without one', async () => {
      repos.getContent.mockRejectedValue(notFound);

      await run();

      expect(git.createTree).toHaveBeenCalledWith(expect.objectContaining({ base_tree: 'basetree' }));
      expect(writtenSnapshots()).toEqual([NEW_SNAPSHOT]);
      expect(git.updateRef).toHaveBeenCalled();
    });

    it('records the pushed commit in the snapshot core writes', async () => {
      repos.getContent.mockRejectedValue(notFound);

      await run();

      expect(mockExec).toHaveBeenCalledWith('./budget-core', expect.arrayContaining(['--commit-sha', 'headsha']), expect.any(Object));
    });

    it('writes history, badge.json and trend.svg in one commit on an existing branch', async () => {
      mockGetInput.mockImplementation(inputs({ badge: 'true', 'trend-chart': 'true' }));
      repos.getContent.mockResolvedValue(existingHistory([{ schema_version: '2.0', commit_sha: 'a', functions: [{ name: 'f', cpu_instructions: 10 }] }]));

      await run();

      const entries = tree();
      expect(entries.map((item) => item.path)).toEqual([HISTORY_FILE, BADGE_FILE, TREND_FILE]);
      expect(JSON.parse(entries.find((item) => item.path === BADGE_FILE)!.content)).toEqual({
        schemaVersion: 1,
        label: 'budget gate',
        message: 'passing',
        color: 'brightgreen',
      });
      expect(entries.find((item) => item.path === TREND_FILE)!.content).toContain('<title id="title">Budget Gate trend</title>');
      expect(entries.find((item) => item.path === TREND_FILE)!.content).toContain('<circle ');
      expect(git.createCommit).toHaveBeenCalledTimes(1);
      expect(git.createCommit).toHaveBeenCalledWith(expect.objectContaining({ parents: ['parentsha'] }));
      expect(git.updateRef).toHaveBeenCalledTimes(1);
      expect(git.createRef).not.toHaveBeenCalled();
    });

    it('creates a new branch with history, badge.json and trend.svg together', async () => {
      mockGetInput.mockImplementation(inputs({ badge: 'true', 'trend-chart': 'true' }));
      repos.getBranch.mockRejectedValue(notFound);

      await run();

      expect(tree().map((item) => item.path)).toEqual([HISTORY_FILE, BADGE_FILE, TREND_FILE]);
      expect(git.createCommit).toHaveBeenCalledWith(expect.objectContaining({ parents: [] }));
      expect(git.createRef).toHaveBeenCalledTimes(1);
      expect(git.updateRef).not.toHaveBeenCalled();
    });

    it('marks the badge as a regression when the latest default-branch run regressed', async () => {
      mockGetInput.mockImplementation(inputs({ badge: 'true' }));
      mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
        fs.writeFileSync(snapshotOf(args), JSON.stringify(NEW_SNAPSHOT));
        return 1;
      });
      repos.getContent.mockResolvedValue(existingHistory([]));

      await run();

      const badge = JSON.parse(tree().find((item) => item.path === BADGE_FILE)!.content);
      expect(badge).toEqual({ schemaVersion: 1, label: 'budget gate', message: 'regression', color: 'red' });
      expect(mockSetFailed).toHaveBeenCalled();
    });

    it.each([
      { name: 'the file is not a history', setup: () => repos.getContent.mockResolvedValue({ data: { type: 'file', sha: 's', content: Buffer.from('{"other":1}').toString('base64') } }), warning: 'has no "snapshots" array' },
      { name: 'the GitHub API fails', setup: () => repos.getBranch.mockRejectedValue(Object.assign(new Error('Server Error'), { status: 500 })), warning: 'Server Error' },
    ])('only warns, without writing, when $name', async ({ setup, warning }) => {
      setup();

      await run();

      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining(warning));
      expect(git.createTree).not.toHaveBeenCalled();
      expect(git.updateRef).not.toHaveBeenCalled();
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it.each([
      { name: 'history-branch is not set', act: () => mockGetInput.mockImplementation(inputs({ 'history-branch': '' })) },
      { name: 'the push is to another branch', act: () => push('refs/heads/feature') },
      { name: 'core fails', act: () => mockExec.mockResolvedValue(2) },
    ])('does not touch the history when $name', async ({ act }) => {
      act();

      await run();

      expect(repos.getBranch).not.toHaveBeenCalled();
      expect(git.createRef).not.toHaveBeenCalled();
      expect(git.updateRef).not.toHaveBeenCalled();
      expect(git.createTree).not.toHaveBeenCalled();
    });

    describe('a re-run of the same commit (#75)', () => {
      it('replaces the trailing snapshot for that commit instead of adding a second one', async () => {
        repos.getContent.mockResolvedValue(existingHistory([snap('a'), snap('headsha')]));

        await run();

        expect(writtenSnapshots()).toEqual([snap('a'), NEW_SNAPSHOT]);
        expect(git.updateRef).toHaveBeenCalled();
        expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Replaced the snapshot for headsha'));
      });

      it('appends when the last snapshot is from another commit', async () => {
        repos.getContent.mockResolvedValue(existingHistory([snap('headsha'), snap('b')]));

        await run();

        // Only the trailing entry is compared; an earlier one for the same commit stays.
        expect(writtenSnapshots()).toEqual([snap('headsha'), snap('b'), NEW_SNAPSHOT]);
        expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Added the snapshot'));
      });

      it.each([
        // A new snapshot needs a function to pass the check before saving (#199).
        { name: 'has no commit_sha', snapshot: { schema_version: '1.0', functions: [{ name: 'f', cpu_instructions: 1 }] } },
        { name: 'has an empty commit_sha', snapshot: { schema_version: '2.0', commit_sha: '', functions: [{ name: 'f', cpu_instructions: 1 }] } },
      ])('appends when the new snapshot $name', async ({ snapshot }) => {
        mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
          fs.writeFileSync(snapshotOf(args), JSON.stringify(snapshot));
          return 0;
        });
        repos.getContent.mockResolvedValue(existingHistory([snap(''), { schema_version: '1.0', functions: [] }]));

        await run();

        expect(writtenSnapshots()).toEqual([snap(''), { schema_version: '1.0', functions: [] }, snapshot]);
      });

      it(`keeps ${HISTORY_LIMIT} snapshots, ending with the new one, when it replaces in a full history`, async () => {
        const full = Array.from({ length: HISTORY_LIMIT }, (_, i) => snap(i === HISTORY_LIMIT - 1 ? 'headsha' : `c${i}`));
        repos.getContent.mockResolvedValue(existingHistory(full));

        await run();

        const written = writtenSnapshots();
        expect(written).toHaveLength(HISTORY_LIMIT);
        expect(written[0]).toEqual(snap('c0'));
        expect(written[HISTORY_LIMIT - 1]).toEqual(NEW_SNAPSHOT);
      });

      it('compares again on a retry after another run wrote the history first', async () => {
        repos.getContent
          .mockResolvedValueOnce(existingHistory([snap('a')]))
          .mockResolvedValueOnce({ data: { type: 'file', sha: 'newersha', content: Buffer.from(JSON.stringify({ snapshots: [snap('a'), snap('headsha')] })).toString('base64') } });
        git.updateRef
          .mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }))
          .mockResolvedValueOnce({ data: {} });

        await run();

        expect(writtenSnapshots(1)).toEqual([snap('a'), NEW_SNAPSHOT]);
      });
    });

    describe('checking up front that the token can write (#74)', () => {
      beforeEach(() => {
        repos.getContent.mockResolvedValue(existingHistory([]));
      });

      it('warns early with the permissions fix and still tries the write when the token cannot push', async () => {
        repos.get = jest.fn().mockResolvedValue({ data: { permissions: { push: false, pull: true } } });

        await run();

        expect(repos.get).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo' });
        expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('permissions: contents: write'));
        expect(repos.get.mock.invocationCallOrder[0]).toBeLessThan(mockExec.mock.invocationCallOrder[0]);
        // The probe is not verified for every token type, so the write is tried anyway.
        expect(git.updateRef).toHaveBeenCalled();
        expect(mockSetFailed).not.toHaveBeenCalled();
      });

      it('writes the history without a warning when the token can push', async () => {
        repos.get = jest.fn().mockResolvedValue({ data: { permissions: { push: true } } });

        await run();

        expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining('contents: write'));
        expect(writtenSnapshots()).toEqual([NEW_SNAPSHOT]);
      });

      it.each([
        { name: 'the check fails', setup: () => jest.fn().mockRejectedValue(Object.assign(new Error('Server Error'), { status: 500 })) },
        { name: 'the answer has no permissions', setup: () => jest.fn().mockResolvedValue({ data: { full_name: 'test-owner/test-repo' } }) },
      ])('still tries the write, without warning, when $name', async ({ setup }) => {
        repos.get = setup();

        await run();

        expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining('contents: write'));
        expect(git.updateRef).toHaveBeenCalled();
        expect(mockSetFailed).not.toHaveBeenCalled();
      });

      it('never puts the token in the log', async () => {
        repos.get = jest.fn().mockRejectedValue(Object.assign(new Error('Bad credentials'), { status: 401 }));

        await run();

        const logged = [...(core.info as jest.Mock).mock.calls, ...(core.warning as jest.Mock).mock.calls].flat().join('\n');
        expect(logged).not.toContain('fake-token');
        expect(core.info).toHaveBeenCalledWith(expect.stringContaining('HTTP 401'));
      });

      it.each([
        { name: 'history-branch is empty', act: () => mockGetInput.mockImplementation(inputs({ 'history-branch': '' })) },
        { name: 'the token is empty', act: () => mockGetInput.mockImplementation(inputs({ 'github-token': '' })) },
        { name: 'the push is to another branch', act: () => push('refs/heads/feature') },
      ])('makes no permission check when $name', async ({ act }) => {
        repos.get = jest.fn();
        act();

        await run();

        expect(repos.get).not.toHaveBeenCalled();
      });
    });

    it('replaces a re-run snapshot and still trims to a lowered history-limit', async () => {
      mockGetInput.mockImplementation(inputs({ 'history-limit': '2' }));
      repos.getContent.mockResolvedValue(existingHistory([snap('a'), snap('b'), snap('headsha')]));

      await run();

      expect(writtenSnapshots()).toEqual([snap('b'), NEW_SNAPSHOT]);
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('dropped 1 older snapshot)'));
    });

    it('shortens the history when history-limit is lowered and logs how many were dropped', async () => {
      mockGetInput.mockImplementation(inputs({ 'history-limit': '3' }));
      const existing = Array.from({ length: 5 }, (_, i) => snap(`c${i}`));
      repos.getContent.mockResolvedValue(existingHistory(existing));

      await run();

      const written = writtenSnapshots();
      expect(written).toEqual([snap('c3'), snap('c4'), NEW_SNAPSHOT]);
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('dropped 3 older snapshots'));
    });

    it.each(['0', '-1', '1.5', 'abc', String(HISTORY_MAX_LIMIT + 1)])(
      'fails before running core when history-limit is invalid (%s)',
      async (bad) => {
        mockGetInput.mockImplementation(inputs({ 'history-limit': bad }));

        await run();

        expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('history-limit'));
        expect(mockExec).not.toHaveBeenCalled();
      },
    );

    it('writes to a custom history-file path in a subfolder', async () => {
      mockGetInput.mockImplementation(inputs({ 'history-file': 'contracts/token/history.json' }));
      repos.getContent.mockRejectedValue(notFound);

      await run();

      expect(repos.getContent).toHaveBeenCalledWith({
        owner: 'test-owner',
        repo: 'test-repo',
        path: 'contracts/token/history.json',
        ref: 'budgetgate-history',
      });
      expect(tree()).toEqual([expect.objectContaining({ path: 'contracts/token/history.json', mode: '100644', type: 'blob' })]);
      expect(git.updateRef).toHaveBeenCalled();
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('contracts/token/history.json'));
    });

    it('fails the step when history-file is invalid', async () => {
      mockGetInput.mockImplementation(inputs({ 'history-file': '../escape.json' }));

      await run();

      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('Invalid history-file'));
    });
  });

  describe('parseHistoryLimit', () => {
    it('returns the default when empty', () => {
      expect(parseHistoryLimit('')).toBe(HISTORY_LIMIT);
      expect(parseHistoryLimit('   ')).toBe(HISTORY_LIMIT);
    });

    it('accepts whole numbers from 1 to HISTORY_MAX_LIMIT', () => {
      expect(parseHistoryLimit('1')).toBe(1);
      expect(parseHistoryLimit('50')).toBe(50);
      expect(parseHistoryLimit(String(HISTORY_MAX_LIMIT))).toBe(HISTORY_MAX_LIMIT);

    });
  });

  describe('validateHistoryFile', () => {
    it.each([
      ['', HISTORY_FILE],
      ['  ', HISTORY_FILE],
      ['history.json', 'history.json'],
      ['contracts/token/history.json', 'contracts/token/history.json'],
    ])('accepts %j -> %j', (input, expected) => {
      expect(validateHistoryFile(input)).toBe(expected);
    });

    it.each([
      '/abs/history.json',
      '../escape.json',
      'a/../../b.json',
      './history.json',
      'contracts\\token.json',
      'bad:name.json',
      'bad name.json',
      'bad#name.json',
      'a//b.json',
      'dir/',
    ])('rejects %j', (input) => {
      expect(() => validateHistoryFile(input)).toThrow(/Invalid history-file/);
    });
  });
});
