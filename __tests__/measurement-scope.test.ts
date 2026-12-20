import * as github from '@actions/github';
import * as fs from 'fs';
import * as path from 'path';
import { BASELINE_CACHE_PATH, BASELINE_CACHE_PREFIX, baselineCachePrefix, measurementScope } from '../src/baseline';
import { run } from '../src/run';
import { mockExec, mockGetInput, mockRestoreCache, mockSaveCache, snapshotOf } from './helpers/mocks';

// Two Budget Gate steps in one workflow must not share a cache entry or a snapshot file (#65).
describe('scoping the baseline per measurement', () => {
  const inputs = (overrides: Record<string, string>) => (name: string) =>
    ({ 'github-token': 'fake-token', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  const push = () => Object.defineProperty(github, 'context', {
    value: { payload: { repository: { default_branch: 'main' }, before: 'prevsha' }, repo: { owner: 'o', repo: 'r' }, sha: 'headsha', ref: 'refs/heads/main', eventName: 'push' },
    writable: true,
  });
  // Runs the Action once and returns the cache keys and the snapshot path core was given.
  const measure = async (overrides: Record<string, string>) => {
    jest.clearAllMocks();
    mockRestoreCache.mockResolvedValue(undefined);
    mockSaveCache.mockResolvedValue(1);
    mockGetInput.mockImplementation(inputs(overrides));
    // The Action checks that the fixture exists before running core (#68).
    for (const file of [overrides['fixture-path'], overrides['new-path']]) {
      if (!file) continue;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{}');
    }
    mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
      fs.mkdirSync(path.dirname(snapshotOf(args)), { recursive: true });
      // One function: a snapshot with none is not saved at all (#199).
      fs.writeFileSync(snapshotOf(args), '{"schema_version":"2.0","functions":[{"name":"f"}]}');
      return 0;
    });
    await run();
    const args: string[] = mockExec.mock.calls.find((c) => c[0] === './budget-core')[1];
    return {
      saveKey: mockSaveCache.mock.calls[0]?.[1] as string,
      restoreKey: mockRestoreCache.mock.calls[0][1] as string,
      restorePrefixes: mockRestoreCache.mock.calls[0][2] as string[],
      snapshot: snapshotOf(args),
    };
  };

  beforeEach(push);

  it('gives two fixtures in one run different cache keys, restore prefixes and snapshot paths', async () => {
    const a = await measure({ 'fixture-path': 'contracts/a/fixture.json' });
    const b = await measure({ 'fixture-path': 'contracts/b/fixture.json' });

    expect(a.saveKey).toMatch(new RegExp(`^${BASELINE_CACHE_PREFIX}[0-9a-f]{12}-headsha$`));
    expect(a.saveKey).not.toBe(b.saveKey);
    expect(a.restoreKey).not.toBe(b.restoreKey);
    expect(a.restorePrefixes).not.toEqual(b.restorePrefixes);
    expect(a.snapshot).not.toBe(b.snapshot);
    expect(a.snapshot.startsWith('.budgetgate/')).toBe(true);
    // A24: the cached path itself stays the same '/'-separated path on every OS.
    expect(mockSaveCache).toHaveBeenCalledWith([BASELINE_CACHE_PATH], expect.any(String), undefined, true);
  });

  it('restores with a prefix that matches neither another measurement nor the old unscoped keys', async () => {
    const a = await measure({ 'fixture-path': 'contracts/a/fixture.json' });
    const b = await measure({ 'fixture-path': 'contracts/b/fixture.json' });

    for (const prefix of a.restorePrefixes) {
      expect(b.saveKey.startsWith(prefix)).toBe(false);
      expect(`${BASELINE_CACHE_PREFIX}0123456789abcdef0123456789abcdef01234567`.startsWith(prefix)).toBe(false);
    }
    expect(a.restoreKey).toBe(`${a.restorePrefixes[0]}prevsha`);
  });

  it('keeps the same keys when only binary-version changes', async () => {
    const one = await measure({ 'fixture-path': 'fixture.json', 'binary-version': '0.2.7' });
    const two = await measure({ 'fixture-path': 'fixture.json', 'binary-version': '0.2.8' });

    expect(one.saveKey).toBe(two.saveKey);
    expect(one.snapshot).toBe(two.snapshot);
  });

  it('scopes --new mode by new-path', async () => {
    const a = await measure({ 'new-path': 'a/new.json' });
    const b = await measure({ 'new-path': 'b/new.json' });

    expect(a.saveKey).not.toBe(b.saveKey);
    expect(a.snapshot).toBe('a/new.json');
  });

  it('treats equivalent spellings of one path as the same measurement', () => {
    const scope = measurementScope('budget/fixture.json', '');
    expect(measurementScope('./budget/fixture.json', '')).toBe(scope);
    expect(measurementScope('budget\\fixture.json', '')).toBe(scope);
    expect(measurementScope('budget//x/../fixture.json', '')).toBe(scope);
    // fixture-path wins over new-path, and new-path defaults to new.json.
    expect(measurementScope('budget/fixture.json', 'other.json')).toBe(scope);
    expect(measurementScope('', '')).toBe(measurementScope('', 'new.json'));
    expect(baselineCachePrefix(scope)).toBe(`${BASELINE_CACHE_PREFIX}${scope}-`);
  });
});
