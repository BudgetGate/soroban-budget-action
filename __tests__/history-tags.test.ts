import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import { checkedHistory, checkedHistoryFile, HISTORY_FILE, serializeHistory } from '../src/history';
import { run } from '../src/run';
import { mockGetInput, mockExec, mockPaginate, mockSetFailed, snapshotOf } from './helpers/mocks';

// Tags in the history file (#205): recorded on tag pushes next to the snapshots list.
describe('history tags', () => {
  const SHA_A = 'a'.repeat(40);
  const SHA_B = 'b'.repeat(40);
  const snap = (commit_sha: string) => ({ schema_version: '2.0', commit_sha, functions: [] });
  const NEW_SNAPSHOT = { schema_version: '2.0', commit_sha: 'headsha', functions: [{ name: 'f', cpu_instructions: 42 }] };
  const notFound = Object.assign(new Error('Not Found'), { status: 404 });
  let repos: Record<string, jest.Mock>;
  let git: Record<string, jest.Mock>;

  const pushTag = (name: string, options: { after?: string; before?: string; deleted?: boolean } = {}) => {
    Object.defineProperty(github, 'context', {
      value: {
        eventName: 'push',
        payload: {
          repository: { default_branch: 'main' },
          before: options.before ?? '0'.repeat(40),
          after: options.deleted ? '0'.repeat(40) : options.after ?? SHA_A,
          deleted: options.deleted === true,
        },
        repo: { owner: 'test-owner', repo: 'test-repo' },
        sha: options.deleted ? '0'.repeat(40) : options.after ?? SHA_A,
        ref: `refs/tags/${name}`,
      },
      writable: true,
    });
  };
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', 'history-branch': 'budgetgate-history', ...overrides } as Record<string, string>)[name] ?? '';
  const existingHistory = (body: unknown) => ({
    data: { type: 'file', sha: 'filesha', content: Buffer.from(JSON.stringify(body)).toString('base64') },
  });
  const written = (call = 0): { snapshots: unknown[]; tags: Record<string, { commit: string; measured: boolean }> } => {
    const entry = git.createTree.mock.calls[call][0].tree.find((item: { path: string }) => item.path === HISTORY_FILE);
    return JSON.parse(entry.content);
  };

  beforeEach(() => {
    pushTag('v1.4.0', { after: SHA_A });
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

  it('records a tag and its commit as measured when the commit has a snapshot', async () => {
    repos.getContent.mockResolvedValue(existingHistory({ snapshots: [snap(SHA_A)] }));

    await run();

    expect(written().snapshots).toEqual([snap(SHA_A)]);
    expect(written().tags).toEqual({ 'v1.4.0': { commit: SHA_A, measured: true } });
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Recorded tag v1.4.0'));
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('stores a tag on a commit that was never measured as measured: false', async () => {
    repos.getContent.mockResolvedValue(existingHistory({ snapshots: [snap(SHA_B)] }));

    await run();

    expect(written().tags).toEqual({ 'v1.4.0': { commit: SHA_A, measured: false } });
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('never measured'));
  });

  it('stores a tag on a commit that was never measured even if core fails', async () => {
    repos.getContent.mockResolvedValue(existingHistory({ snapshots: [] }));
    mockExec.mockResolvedValue(2);

    await run();

    expect(written().tags).toEqual({ 'v1.4.0': { commit: SHA_A, measured: false } });
  });

  it('creates the history branch with the tag when it does not exist', async () => {
    repos.getBranch.mockRejectedValue(notFound);

    await run();

    expect(written()).toEqual({ snapshots: [], tags: { 'v1.4.0': { commit: SHA_A, measured: false } } });
    expect(git.createCommit).toHaveBeenCalledWith(expect.objectContaining({ parents: [] }));
    expect(git.createRef).toHaveBeenCalled();
  });

  it('moves an existing tag entry to the new commit', async () => {
    repos.getContent.mockResolvedValue(existingHistory({ snapshots: [snap(SHA_A)], tags: { 'v1.4.0': { commit: SHA_A, measured: true } } }));
    pushTag('v1.4.0', { after: SHA_B });

    await run();

    expect(written().tags).toEqual({ 'v1.4.0': { commit: SHA_B, measured: false } });
  });

  it('removes a deleted tag entry', async () => {
    repos.getContent.mockResolvedValue(existingHistory({ snapshots: [snap(SHA_A)], tags: { 'v1.4.0': { commit: SHA_A, measured: true }, 'v1.0.0': { commit: SHA_B, measured: false } } }));
    pushTag('v1.4.0', { before: SHA_A, deleted: true });

    await run();

    expect(written().tags).toEqual({ 'v1.0.0': { commit: SHA_B, measured: false } });
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Removed tag v1.4.0'));
  });

  it('uses the existing retry when another run writes the history first', async () => {
    repos.getContent
      .mockResolvedValueOnce(existingHistory({ snapshots: [] }))
      .mockResolvedValueOnce(existingHistory({ snapshots: [snap(SHA_B)] }));
    git.updateRef
      .mockRejectedValueOnce(Object.assign(new Error('Update is not a fast forward'), { status: 422 }))
      .mockResolvedValueOnce({ data: {} });

    await run();

    expect(git.updateRef).toHaveBeenCalledTimes(2);
    expect(written(1).tags).toEqual({ 'v1.4.0': { commit: SHA_A, measured: false } });
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('retrying'));
  });

  it('does not touch the history on a branch push or without history-branch', async () => {
    pushTag('v1.4.0', { after: SHA_A });
    mockGetInput.mockImplementation(inputs({ 'history-branch': '' }));

    await run();
    expect(git.createTree).not.toHaveBeenCalled();

    Object.defineProperty(github, 'context', {
      value: {
        eventName: 'push',
        payload: { repository: { default_branch: 'main' }, before: SHA_A, after: SHA_B },
        repo: { owner: 'test-owner', repo: 'test-repo' },
        sha: SHA_B,
        ref: 'refs/heads/main',
      },
      writable: true,
    });
    mockGetInput.mockImplementation(inputs());
    repos.getContent.mockResolvedValue(existingHistory({ snapshots: [] }));

    await run();

    const body = written();
    expect(body.tags ?? {}).toEqual({});
  });

  it('warns instead of overwriting a history whose tags are invalid', async () => {
    repos.getContent.mockResolvedValue(existingHistory({ snapshots: [], tags: 'not-an-object' }));

    await run();

    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('tags'));
    expect(git.createTree).not.toHaveBeenCalled();
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  describe('format', () => {
    it('keeps the tags object next to snapshots and is ignored by readers that only read snapshots', () => {
      const snapshots = [snap(SHA_A)];
      const tags = { 'v1.4.0': { commit: SHA_A, measured: true } };
      const text = serializeHistory(snapshots, tags);
      expect(text).toContain('],"tags":');
      expect(JSON.parse(text).snapshots).toEqual(snapshots);
      expect(checkedHistory(text, 'budgetgate-history')).toEqual(snapshots);
      expect(checkedHistoryFile(text, 'budgetgate-history')).toEqual({ snapshots, tags });
    });

    it('writes the same bytes as before when there are no tags', () => {
      expect(serializeHistory([snap(SHA_A)])).toBe(`{"snapshots":[\n${JSON.stringify(snap(SHA_A))}\n]}\n`);
    });
  });
});
