import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import { baselineCachePrefix, measurementScope, parseBaselineCacheKeep } from '../src/baseline';
import { run } from '../src/run';
import { mockExec, mockGetInput, mockSetFailed, snapshotOf } from './helpers/mocks';

// Old baseline cache entries are removed after a successful save, never before, and only entries
// with this measurement's prefix (#204).
describe('baseline cache cleanup', () => {
  const PREFIX = baselineCachePrefix(measurementScope('fixture.json', ''));
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'ghs_workflowtoken', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  const warnings = () => (core.warning as jest.Mock).mock.calls.map(([m]) => String(m));
  let getList: jest.Mock;
  let deleteById: jest.Mock;

  beforeEach(() => {
    Object.defineProperty(github, 'context', {
      value: { ...github.context, eventName: 'push', ref: 'refs/heads/main', sha: 'abcdef1234567', payload: { repository: { default_branch: 'main' } } },
      writable: true,
    });
    getList = jest.fn().mockResolvedValue({ data: { actions_caches: [] } });
    deleteById = jest.fn().mockResolvedValue({});
    const base = (github.getOctokit as jest.Mock)();
    (github.getOctokit as jest.Mock).mockReturnValue({
      ...base,
      rest: { ...base.rest, actions: { getActionsCacheList: getList, deleteActionsCacheById: deleteById } },
    });
    mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
      fs.writeFileSync(snapshotOf(args), JSON.stringify({ schema_version: '1.0', functions: [{ name: 'f' }] }));
      return 0;
    });
  });

  it('keeps the newest N entries of this measurement and deletes older ones', async () => {
    mockGetInput.mockImplementation(inputs({ 'baseline-cache-keep': '2' }));
    getList.mockResolvedValue({
      data: {
        actions_caches: [
          { id: 1, key: `${PREFIX}old1`, last_accessed_at: '2026-01-01T00:00:00Z' },
          { id: 2, key: `${PREFIX}old2`, last_accessed_at: '2026-01-02T00:00:00Z' },
          { id: 3, key: `${PREFIX}new1`, last_accessed_at: '2026-01-03T00:00:00Z' },
          { id: 4, key: `${PREFIX}new2`, last_accessed_at: '2026-01-04T00:00:00Z' },
          { id: 9, key: 'some-other-cache-key', last_accessed_at: '2026-01-01T00:00:00Z' },
        ],
      },
    });

    await run();

    expect(getList).toHaveBeenCalledWith(expect.objectContaining({ key: PREFIX, per_page: 100 }));
    expect(deleteById).toHaveBeenCalledTimes(2);
    expect(deleteById).toHaveBeenCalledWith(expect.objectContaining({ cache_id: 1 }));
    expect(deleteById).toHaveBeenCalledWith(expect.objectContaining({ cache_id: 2 }));
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('does not clean up when baseline-cache-keep is empty, even on a push', async () => {
    mockGetInput.mockImplementation(inputs());

    await run();

    expect(getList).not.toHaveBeenCalled();
    expect(deleteById).not.toHaveBeenCalled();
  });

  it('turns a missing actions: write permission into a warning', async () => {
    mockGetInput.mockImplementation(inputs({ 'baseline-cache-keep': '2' }));
    getList.mockRejectedValue(Object.assign(new Error('Resource not accessible by integration'), { status: 403 }));

    await run();

    const message = warnings().find((w) => w.startsWith('Could not clean up old baselines from the cache'))!;
    expect(message).toContain('`actions: write`');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('fails the step for a baseline-cache-keep that is not a whole number from 1 to 1000', async () => {
    mockGetInput.mockImplementation(inputs({ 'baseline-cache-keep': 'many' }));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith('baseline-cache-keep must be a whole number from 1 to 1000, not "many"');
  });

  it('parses values and rejects out-of-range ones', () => {
    expect(parseBaselineCacheKeep('')).toBeUndefined();
    expect(parseBaselineCacheKeep(' 5 ')).toBe(5);
    expect(() => parseBaselineCacheKeep('0')).toThrow('from 1 to 1000');
    expect(() => parseBaselineCacheKeep('1001')).toThrow('from 1 to 1000');
    expect(() => parseBaselineCacheKeep('1.5')).toThrow('whole number');
  });
});
