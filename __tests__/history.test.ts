import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import { BADGE_FILE, HISTORY_FILE, HISTORY_LIMIT, TREND_FILE, validateHistoryFile } from '../src/history';
import { run } from '../src/run';
import { mockGetInput, mockSetFailed, mockExec, mockPaginate } from './helpers/mocks';

describe('soroban-budget-action', () => {
  describe('history', () => {
    const NEW_SNAPSHOT = { schema_version: '2.0', commit_sha: 'headsha', functions: [{ name: 'f', cpu_instructions: 42 }] };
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
      mockGetInput.mockImplementation(inputs());
      mockExec.mockImplementation(async () => {
        fs.writeFileSync('new.json', JSON.stringify(NEW_SNAPSHOT));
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
      repos.getContent.mockResolvedValue(existingHistory([{ commit_sha: 'a' }, { commit_sha: 'b' }]));

      await run();

      expect(repos.getContent).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', path: HISTORY_FILE, ref: 'budgetgate-history' });
      expect(git.createTree).toHaveBeenCalledWith(expect.objectContaining({ base_tree: 'basetree' }));
      expect(writtenSnapshots()).toEqual([{ commit_sha: 'a' }, { commit_sha: 'b' }, NEW_SNAPSHOT]);
      expect(git.createCommit).toHaveBeenCalledWith(expect.objectContaining({ parents: ['parentsha'], tree: 'treesha' }));
      expect(git.updateRef).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', ref: 'heads/budgetgate-history', sha: 'commitsha', force: false });
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it('reads a history over 1 MB through the blob API', async () => {
      // The Contents API answers files over 1 MB with an empty content and encoding "none".
      repos.getContent.mockResolvedValue({ data: { type: 'file', sha: 'filesha', size: 1_500_000, encoding: 'none', content: '' } });
      git.getBlob = jest.fn().mockResolvedValue({ data: { content: Buffer.from(JSON.stringify({ snapshots: [{ commit_sha: 'a' }] })).toString('base64') } });

      await run();

      expect(git.getBlob).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', file_sha: 'filesha' });
      expect(writtenSnapshots()).toEqual([{ commit_sha: 'a' }, NEW_SNAPSHOT]);
      expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining(HISTORY_FILE));
    });

    it('reads the history again and retries when another run wrote it first', async () => {
      repos.getContent
        .mockResolvedValueOnce(existingHistory([{ commit_sha: 'a' }]))
        .mockResolvedValueOnce({ data: { type: 'file', sha: 'newersha', content: Buffer.from(JSON.stringify({ snapshots: [{ commit_sha: 'a' }, { commit_sha: 'b' }] })).toString('base64') } });
      git.createCommit
        .mockResolvedValueOnce({ data: { sha: 'commit1' } })
        .mockResolvedValueOnce({ data: { sha: 'commit2' } });
      git.updateRef
        .mockRejectedValueOnce(Object.assign(new Error('Update is not a fast forward'), { status: 422 }))
        .mockResolvedValueOnce({ data: {} });

      await run();

      expect(git.updateRef).toHaveBeenCalledTimes(2);
      expect(git.updateRef).toHaveBeenLastCalledWith({ owner: 'test-owner', repo: 'test-repo', ref: 'heads/budgetgate-history', sha: 'commit2', force: false });
      expect(writtenSnapshots(1)).toEqual([{ commit_sha: 'a' }, { commit_sha: 'b' }, NEW_SNAPSHOT]);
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
      const full = Array.from({ length: HISTORY_LIMIT }, (_, i) => ({ commit_sha: `c${i}` }));
      repos.getContent.mockResolvedValue(existingHistory(full));

      await run();

      const written = writtenSnapshots();
      expect(written).toHaveLength(HISTORY_LIMIT);
      expect(written[0]).toEqual({ commit_sha: 'c1' });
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
      repos.getContent.mockResolvedValue(existingHistory([{ commit_sha: 'a', functions: [{ name: 'f', cpu_instructions: 10 }] }]));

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
      mockExec.mockImplementation(async () => {
        fs.writeFileSync('new.json', JSON.stringify(NEW_SNAPSHOT));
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
