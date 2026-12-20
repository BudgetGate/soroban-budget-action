import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import * as path from 'path';
import { BASELINE_CACHE_PATH, BASELINE_CACHE_PREFIX, baselineCachePrefix, measurementScope } from '../src/baseline';
import { checkedHistory } from '../src/history';
import { run } from '../src/run';
import { checkSnapshot, checkSnapshotFile } from '../src/snapshot';
import { mockCreateComment, mockExec, mockGetInput, mockPaginate, mockRestoreCache, mockSaveCache, mockSetFailed, snapshotOf, fixtureSnapshot } from './helpers/mocks';

// Snapshots are checked before they become a baseline or history, and after a restore (#199).
const FIXTURES = path.join(__dirname, 'fixtures', 'snapshots');
const fixture = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
const snapshot = (functions: unknown[], version = '2.0') => ({ schema_version: version, functions });
const fn = (name: string, extra: Record<string, unknown> = {}) => ({ name, cpu_instructions: 1000, read_bytes: 0, write_bytes: 80, read_entries: 3, write_entries: 1, memory_bytes: null, pct_of_network_cap: 0.75, ...extra });

describe('checkSnapshot', () => {
  // Real snapshots written by soroban-budget-core: 1.0 from its first CLI commit (eb5f094), 2.0
  // from testdata/counter on main.
  it.each(['core-1.0-baseline.json', 'core-1.0-new.json', 'core-2.0-counter-v1.json', 'core-2.0-counter-v2.json'])('accepts the real snapshot %s', (name) => {
    const result = checkSnapshot(fixture(name));
    expect(result).toEqual({ ok: true, version: (fixture(name) as { schema_version: string }).schema_version, functions: 1 });
  });

  it.each([
    ['not an object', [], 'it is not a JSON object'],
    ['no schema_version', { functions: [fn('f')] }, 'its schema_version is null; this Action reads 1.0 and 2.0'],
    ['an unknown schema_version', snapshot([fn('f')], '3.0'), 'its schema_version is "3.0"; this Action reads 1.0 and 2.0'],
    ['no functions array', { schema_version: '2.0' }, 'it has no functions array'],
    ['no functions', snapshot([]), 'it has no functions'],
    ['a function that is not an object', snapshot(['f']), 'functions[0] is not an object'],
    ['a function without a name', snapshot([fn('f'), { cpu_instructions: 1 }]), 'functions[1] has no name'],
    ['a repeated name', snapshot([fn('mint'), fn('burn'), fn('mint')]), 'the name "mint" is used by two functions; core compares functions by name'],
    ['a number written as a string', snapshot([fn('f', { cpu_instructions: '1000' })]), 'functions[0] (f) has cpu_instructions "1000", not a number of at least 0'],
    ['a negative value', snapshot([fn('f', { write_bytes: -1 })]), 'functions[0] (f) has write_bytes -1, not a number of at least 0'],
    ['null where a number is required', snapshot([fn('f', { cpu_instructions: null })]), 'functions[0] (f) has cpu_instructions null, not a number of at least 0'],
  ])('rejects %s', (_label, data, reason) => {
    expect(checkSnapshot(data)).toEqual({ ok: false, reason });
  });

  it('accepts null memory_bytes and absent entry counts, as SCHEMA.md allows', () => {
    expect(checkSnapshot(snapshot([fn('f', { memory_bytes: null, read_entries: null, write_entries: null })])).ok).toBe(true);
    const { read_entries: _r, write_entries: _w, ...old } = fn('f');
    expect(checkSnapshot(snapshot([old], '1.0')).ok).toBe(true);
  });

  it('checks a very large snapshot quickly, and finds a repeat at its end', () => {
    const many = Array.from({ length: 100_000 }, (_, i) => fn(`fn_${i}`));
    const started = Date.now();
    expect(checkSnapshot(snapshot(many))).toEqual({ ok: true, version: '2.0', functions: 100_000 });
    expect(checkSnapshot(snapshot([...many, fn('fn_0')]))).toMatchObject({ ok: false, reason: expect.stringContaining('"fn_0" is used by two functions') });
    // A generous bound, so a busy CI runner does not fail it; a check that compared every pair of
    // names would take minutes here.
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('reports a file that is not JSON', () => {
    fs.writeFileSync('broken.json', '{"schema_version": "2.0", ');
    expect(checkSnapshotFile('broken.json')).toMatchObject({ ok: false, reason: expect.stringMatching(/^it is not valid JSON/) });
    expect(checkSnapshotFile('missing.json')).toMatchObject({ ok: false, reason: expect.stringMatching(/^it could not be read/) });
  });
});

describe('saving the snapshot', () => {
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', 'baseline-path': 'baseline.json', ...overrides } as Record<string, string>)[name] ?? '';
  let repos: Record<string, jest.Mock>;
  let git: Record<string, jest.Mock>;
  const push = () => {
    Object.defineProperty(github, 'context', {
      value: { payload: { repository: { default_branch: 'main' }, before: 'prevsha' }, repo: { owner: 'o', repo: 'r' }, sha: 'headsha', ref: 'refs/heads/main', eventName: 'push' },
      writable: true,
    });
    repos = {
      getBranch: jest.fn().mockResolvedValue({ data: { commit: { sha: 'parentsha', commit: { tree: { sha: 'basetree' } } } } }),
      getContent: jest.fn().mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 })),
    };
    git = {
      createTree: jest.fn().mockResolvedValue({ data: { sha: 'treesha' } }),
      createCommit: jest.fn().mockResolvedValue({ data: { sha: 'commitsha' } }),
      createRef: jest.fn().mockResolvedValue({ data: {} }),
      updateRef: jest.fn().mockResolvedValue({ data: {} }),
    };
    (github.getOctokit as jest.Mock).mockReturnValue({ paginate: mockPaginate, rest: { repos, git, issues: {} } });
  };
  // core writes the given snapshot and exits with exitCode.
  const core_ = (data: unknown, exitCode = 0) => async (_cmd: string, args: string[]) => {
    fs.writeFileSync(snapshotOf(args), typeof data === 'string' ? data : JSON.stringify(data));
    return exitCode;
  };

  beforeEach(() => {
    push();
    mockGetInput.mockImplementation(inputs({ 'history-branch': 'budgetgate-history' }));
  });

  it('saves a valid snapshot as the baseline and in the history', async () => {
    mockExec.mockImplementation(core_(fixture('core-2.0-counter-v1.json')));

    await run();

    expect(mockSaveCache).toHaveBeenCalledWith([BASELINE_CACHE_PATH], `${baselineCachePrefix(measurementScope('fixture.json', ''))}headsha`, undefined, true);
    expect(git.updateRef).toHaveBeenCalled();
  });

  it.each([
    ['no functions', snapshot([]), 'it has no functions'],
    ['an unknown version', snapshot([fn('f')], '9.9'), 'its schema_version is "9.9"'],
    ['values that are not numbers', snapshot([fn('f', { read_bytes: 'lots' })]), 'has read_bytes "lots"'],
  ])('does not save a snapshot with %s, and the result does not change', async (_label, data, reason) => {
    mockExec.mockImplementation(core_(data));

    await run();

    expect(core.warning).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^The snapshot \\S+ is not saved as the baseline or added to history\\.json: .*${reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*\\. The result of this run is not affected; the previous baseline stays\\.$`)));
    expect(mockSaveCache).not.toHaveBeenCalled();
    expect(git.updateRef).not.toHaveBeenCalled();
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('still fails for the regression when the snapshot is not saved', async () => {
    mockExec.mockImplementation(core_(snapshot([]), 1));

    await run();

    expect(mockSaveCache).not.toHaveBeenCalled();
    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('regression'));
  });

  it('saves a snapshot with far fewer functions than the baseline, with a warning naming the numbers', async () => {
    fs.writeFileSync('baseline.json', JSON.stringify(snapshot(Array.from({ length: 20 }, (_, i) => fn(`f${i}`)))));
    mockExec.mockImplementation(core_(snapshot([fn('f0'), fn('f1'), fn('f2')])));

    await run();

    expect(core.warning).toHaveBeenCalledWith(`The snapshot ${fixtureSnapshot()} has 3 functions, the baseline had 20. It is saved as the new baseline, so the missing functions are not compared on later pull requests; if they were left out by mistake, fix the fixture and run again.`);
    expect(mockSaveCache).toHaveBeenCalled();
  });

  it('does not warn for a small drop', async () => {
    fs.writeFileSync('baseline.json', JSON.stringify(snapshot([fn('a'), fn('b'), fn('c')])));
    mockExec.mockImplementation(core_(snapshot([fn('a'), fn('b')])));

    await run();

    expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining('the baseline had'));
    expect(mockSaveCache).toHaveBeenCalled();
  });

  it.each([
    ['not JSON', '{"snapshots": [', 'is not valid JSON'],
    ['an entry that is not a snapshot', JSON.stringify({ snapshots: [{ commit_sha: 'a' }] }), 'has an entry that is not a snapshot (snapshots[0] needs schema_version and a functions array)'],
  ])('never overwrites a history that is %s, and says how to repair it', async (_label, text, reason) => {
    repos.getContent.mockResolvedValue({ data: { type: 'file', sha: 'filesha', size: text.length, content: Buffer.from(text).toString('base64') } });
    mockExec.mockImplementation(core_(fixture('core-2.0-counter-v1.json')));

    await run();

    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining(reason));
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Repair it in a commit on budgetgate-history (it must stay {"snapshots": [...]}, oldest first), or delete it to start a new history; until then nothing is added.'));
    expect(git.updateRef).not.toHaveBeenCalled();
    expect(mockSaveCache).toHaveBeenCalled();
  });

  it('keeps old history entries that only have the shape of a snapshot', () => {
    const text = JSON.stringify({ snapshots: [snapshot([]), fixture('core-1.0-baseline.json')] });
    expect(checkedHistory(text, 'budgetgate-history')).toHaveLength(2);
  });
});

describe('checking a restored baseline', () => {
  const inputs = (name: string) => ({ 'github-token': 'fake-token', 'fixture-path': 'fixture.json', 'binary-path': './budget-core' } as Record<string, string>)[name] ?? '';
  const restores = (content: string) => mockRestoreCache.mockImplementation(async () => {
    fs.mkdirSync('.budgetgate', { recursive: true });
    fs.writeFileSync(BASELINE_CACHE_PATH, content);
    return `${BASELINE_CACHE_PREFIX}basesha`;
  });

  beforeEach(() => {
    mockGetInput.mockImplementation(inputs);
    mockExec.mockResolvedValue(0);
  });

  it('uses a valid cached baseline', async () => {
    restores(JSON.stringify(fixture('core-2.0-counter-v1.json')));

    await run();

    expect(JSON.parse(fs.readFileSync(BASELINE_CACHE_PATH, 'utf8'))).toEqual(fixture('core-2.0-counter-v1.json'));
    expect(mockCreateComment.mock.calls[0][0].body).not.toContain('No baseline found');
  });

  it('replaces an invalid cached baseline with the empty one, and says why', async () => {
    restores(JSON.stringify(snapshot([fn('mint'), fn('mint')])));

    await run();

    expect(core.warning).toHaveBeenCalledWith(`The cached baseline ${BASELINE_CACHE_PREFIX}basesha is not used: the name "mint" is used by two functions; core compares functions by name. Every function will show as new; the next default-branch run saves a new baseline.`);
    expect(JSON.parse(fs.readFileSync(BASELINE_CACHE_PATH, 'utf8')).functions).toEqual([]);
    const body: string = mockCreateComment.mock.calls[0][0].body;
    expect(body).toContain('**No baseline found**');
    expect(body).toContain(`> The cached baseline \`${BASELINE_CACHE_PREFIX}basesha\` was not used: it is not a valid snapshot (the name "mint" is used by two functions; core compares functions by name).`);
    expect(mockSetFailed).not.toHaveBeenCalled();
  });
});
