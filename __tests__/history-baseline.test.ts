import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import * as path from 'path';
import { BASELINE_CACHE_PATH, baselineCachePrefix, measurementScope } from '../src/baseline';
import { run } from '../src/run';
import { mockCreateComment, mockExec, mockGetInput, mockPaginate, mockRestoreCache, mockSetFailed } from './helpers/mocks';

// When the cache has no baseline, a pull request uses a snapshot from history.json on the
// history branch before falling back to an empty baseline (#61).
describe('restoring the baseline from the history branch', () => {
  const notFound = Object.assign(new Error('Not Found'), { status: 404 });
  const snapshot = (sha: string, cpu: number) => ({ schema_version: '2.0', commit_sha: sha, functions: [{ name: 'f', cpu_instructions: cpu }] });
  const history = (snapshots: unknown[]) => ({
    data: { type: 'file', sha: 'filesha', size: 1, content: Buffer.from(JSON.stringify({ snapshots })).toString('base64') },
  });
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', 'history-branch': 'budgetgate-history', ...overrides } as Record<string, string>)[name] ?? '';
  const commentBody = (): string => mockCreateComment.mock.calls[0][0].body;
  const baselineArg = () => mockExec.mock.calls.find((c) => Array.isArray(c[1]) && c[1][0] === '--baseline')?.[1][1];
  let getContent: jest.Mock;
  let getBlob: jest.Mock;

  beforeEach(() => {
    // A pull request whose base commit is 'basesha'; HEAD^1 is not available.
    mockExec.mockImplementation(async () => 0);
    mockGetInput.mockImplementation(inputs());
    mockRestoreCache.mockResolvedValue(undefined);
    getContent = jest.fn().mockResolvedValue(history([snapshot('oldsha', 1), snapshot('basesha', 2), snapshot('newsha', 3)]));
    getBlob = jest.fn();
    (github.getOctokit as jest.Mock).mockReturnValue({
      paginate: mockPaginate,
      rest: {
        issues: { createComment: mockCreateComment, updateComment: jest.fn(), listComments: jest.fn() },
        repos: { getContent },
        git: { getBlob },
      },
    });
  });

  it('uses the snapshot of the base commit and says where it came from', async () => {
    await run();

    expect(getContent).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', path: 'history.json', ref: 'budgetgate-history' });
    expect(baselineArg()).toBe(BASELINE_CACHE_PATH);
    expect(JSON.parse(fs.readFileSync(BASELINE_CACHE_PATH, 'utf8'))).toEqual(snapshot('basesha', 2));
    expect(commentBody()).toContain('**Baseline restored from `history.json` on `budgetgate-history`, commit `basesha`:**');
    expect(commentBody()).not.toContain('Welcome to Budget Gate');
    expect(commentBody()).not.toContain('not the base commit');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('uses the newest snapshot when the history has none of the base commit, and says so', async () => {
    getContent.mockResolvedValue(history([snapshot('oldsha', 1), snapshot('newsha', 3)]));

    await run();

    expect(JSON.parse(fs.readFileSync(BASELINE_CACHE_PATH, 'utf8'))).toEqual(snapshot('newsha', 3));
    expect(commentBody()).toContain('commit `newsha`, which is not the base commit (`basesha`)');
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('comparing against its newest, commit newsha'));
  });

  it('reads a history over 1 MB through the blob API', async () => {
    const content = Buffer.from(JSON.stringify({ snapshots: [snapshot('basesha', 2)] })).toString('base64');
    getContent.mockResolvedValue({ data: { type: 'file', sha: 'filesha', size: 2_000_000, content: '' } });
    getBlob.mockResolvedValue({ data: { content } });

    await run();

    expect(getBlob).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', file_sha: 'filesha' });
    expect(JSON.parse(fs.readFileSync(BASELINE_CACHE_PATH, 'utf8'))).toEqual(snapshot('basesha', 2));
  });

  it.each([
    ['the branch or file is missing', () => getContent.mockRejectedValue(notFound), 'has no snapshot to use instead'],
    ['the history is empty', () => getContent.mockResolvedValue(history([])), 'has no snapshot to use instead'],
    ['the file is not a history', () => getContent.mockResolvedValue({ data: { type: 'file', sha: 's', size: 2, content: Buffer.from('{}').toString('base64') } }), 'Could not read history.json'],
    ['the GitHub API fails', () => getContent.mockRejectedValue(Object.assign(new Error('Server Error'), { status: 500 })), 'Could not read history.json'],
    ['the snapshot has no functions', () => getContent.mockResolvedValue(history([{ schema_version: '2.0', commit_sha: 'basesha' }])), 'is not a snapshot'],
    ['the snapshot has no schema_version', () => getContent.mockResolvedValue(history([{ commit_sha: 'basesha', functions: [] }])), 'is not a snapshot'],
  ])('falls back to an empty baseline, with a warning, when %s', async (_label, setUp, warning) => {
    setUp();

    await run();

    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining(warning));
    expect(JSON.parse(fs.readFileSync(BASELINE_CACHE_PATH, 'utf8')).functions).toEqual([]);
    expect(commentBody()).toContain('Welcome to Budget Gate');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('never reads the history when history-branch is not set', async () => {
    mockGetInput.mockImplementation(inputs({ 'history-branch': '' }));

    await run();

    expect(getContent).not.toHaveBeenCalled();
    expect(commentBody()).toContain('Welcome to Budget Gate');
  });

  it('never reads the history when the cache has a baseline', async () => {
    // A restore writes the cached snapshot, as @actions/cache does; it must pass the check (#199).
    mockRestoreCache.mockImplementation(async () => {
      fs.mkdirSync(path.dirname(BASELINE_CACHE_PATH), { recursive: true });
      fs.writeFileSync(BASELINE_CACHE_PATH, '{"schema_version":"2.0","functions":[{"name":"f"}]}');
      return `${baselineCachePrefix(measurementScope('fixture.json', ''))}basesha`;
    });

    await run();

    expect(getContent).not.toHaveBeenCalled();
  });

  it('also uses the history when restoring the cache throws', async () => {
    mockRestoreCache.mockRejectedValue(new Error('cache service down'));

    await run();

    expect(JSON.parse(fs.readFileSync(BASELINE_CACHE_PATH, 'utf8'))).toEqual(snapshot('basesha', 2));
    expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining('Every function will show as new'));
  });
});
