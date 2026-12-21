import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as github from '@actions/github';
import * as fs from 'fs';
import { BASELINE_CACHE_PATH, baselineCachePrefix, measurementScope } from '../src/baseline';
import { baselineFacts, run } from '../src/run';
import { mockCreateComment, mockExec, mockGetInput, mockListComments, mockPaginate, mockRestoreCache, mockSetFailed, mockSetOutput, mockUpdateComment } from './helpers/mocks';

// Which baseline was used, for later steps (#113). Each baseline-source value is reached here.
describe('baseline outputs', () => {
  // Cache keys are per measurement (#65): fixture.json's prefix.
  const PREFIX = baselineCachePrefix(measurementScope('fixture.json', ''));
  const snap = (extra: Record<string, unknown> = {}) => JSON.stringify({ schema_version: '2.0', functions: [{ name: 'f', cpu_instructions: 1 }], ...extra });
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'baseline-path': 'baseline.json', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  const output = (name: string) => mockSetOutput.mock.calls.filter(([n]) => n === name).map(([, v]) => v).at(-1);
  const comment = () => mockCreateComment.mock.calls[0]?.[0].body as string;
  const restores = (key: string, content: string) => mockRestoreCache.mockImplementation(async () => {
    fs.mkdirSync('.budgetgate', { recursive: true });
    fs.writeFileSync(BASELINE_CACHE_PATH, content);
    return key;
  });
  const octokit = (repos: Record<string, jest.Mock>) => (github.getOctokit as jest.Mock).mockReturnValue({
    paginate: mockPaginate,
    rest: { issues: { createComment: mockCreateComment, updateComment: mockUpdateComment, listComments: mockListComments }, repos },
  });

  beforeEach(() => {
    mockGetInput.mockImplementation(inputs());
    mockExec.mockResolvedValue(0);
  });

  it('file: the baseline file, with the commit and age it records', async () => {
    fs.writeFileSync('baseline.json', snap({ commit_sha: 'abc1234', generated_at: new Date(Date.now() - 3 * 86400000).toISOString() }));
    Object.defineProperty(github, 'context', { value: { ...github.context, payload: {}, eventName: 'push', ref: 'refs/heads/main' }, writable: true });

    await run();

    expect(output('baseline-source')).toBe('file');
    expect(output('baseline-commit')).toBe('abc1234');
    expect(output('baseline-age-days')).toBe('3');
    expect(output('baseline-generated-at')).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('base-commit: a committed baseline read from the base commit', async () => {
    fs.writeFileSync('baseline.json', snap());
    (exec.getExecOutput as jest.Mock).mockImplementation(async (_cmd: string, args: string[]) =>
      args[0] === 'ls-files' && args[args.length - 1] === 'baseline.json' ? { exitCode: 0, stdout: 'baseline.json\n', stderr: '' } : { exitCode: 1, stdout: '', stderr: '' });
    octokit({ getContent: jest.fn().mockResolvedValue({ data: snap({ commit_sha: 'base000' }) }) });

    await run();

    expect(output('baseline-source')).toBe('base-commit');
    expect(output('baseline-commit')).toBe('base000');
  });

  it('release: a snapshot attached to a release', async () => {
    mockGetInput.mockImplementation(inputs({ 'baseline-release': 'v1.0.0' }));
    octokit({
      getReleaseByTag: jest.fn().mockResolvedValue({ data: { tag_name: 'v1.0.0', assets: [{ id: 7, name: 'baseline.json', size: 100 }] } }),
      getReleaseAsset: jest.fn().mockResolvedValue({ data: Buffer.from(snap({ commit_sha: 'rel1234' })) }),
    });

    await run();

    expect(output('baseline-source')).toBe('release');
    expect(output('baseline-commit')).toBe('rel1234');
  });

  it('cache: the snapshot cached for the base commit, whose commit comes from the key when the snapshot has none', async () => {
    restores(`${PREFIX}basesha`, snap({ commit_sha: 'dynamic' }));

    await run();

    expect(output('baseline-source')).toBe('cache');
    expect(output('baseline-commit')).toBe('basesha');
    expect(output('baseline-age-days')).toBe('');
    expect(comment()).toContain('Baseline commit: `basesha`, age: unknown.');
  });

  it('cache-other-commit: the newest cached snapshot of another commit', async () => {
    restores(`${PREFIX}0123456789abcdef`, snap());

    await run();

    expect(output('baseline-source')).toBe('cache-other-commit');
    expect(output('baseline-commit')).toBe('0123456789abcdef');
    expect(comment()).toContain('**Baseline from another commit:**');
  });

  it('history: a snapshot from history-file on history-branch, after the cache had none (#61)', async () => {
    mockGetInput.mockImplementation(inputs({ 'history-branch': 'budgetgate-history' }));
    const history = { snapshots: [JSON.parse(snap({ commit_sha: 'basesha' }))] };
    octokit({ getContent: jest.fn().mockResolvedValue({ data: { type: 'file', sha: 'filesha', size: 1, content: Buffer.from(JSON.stringify(history)).toString('base64') } }) });

    await run();

    expect(output('baseline-source')).toBe('history');
    expect(output('baseline-commit')).toBe('basesha');
    expect(output('baseline_found')).toBe('true');
    expect(comment()).toContain('**Baseline restored from `history.json` on `budgetgate-history`, commit `basesha`:**');
  });

  it('none: nothing found; the first-run note and no baseline line', async () => {
    await run();

    expect(output('baseline-source')).toBe('none');
    expect(output('baseline_found')).toBe('false');
    expect(output('baseline-commit')).toBe('');
    expect(comment()).toContain('> **Welcome to Budget Gate.** This is the first report, so there is nothing to compare against yet and every function is shown as 🆕 NEW.');
    expect(comment()).not.toContain('Baseline commit:');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('unusable: a baseline core cannot read is replaced by an empty one, with the reason', async () => {
    fs.writeFileSync('baseline.json', snap({ schema_version: '3.0' }));
    Object.defineProperty(github, 'context', { value: { ...github.context, payload: {}, eventName: 'push', ref: 'refs/heads/main' }, writable: true });

    await run();

    expect(output('baseline-source')).toBe('unusable');
    expect(output('baseline_found')).toBe('false');
    expect(mockExec.mock.calls[0][1].slice(0, 2)).toEqual(['--baseline', BASELINE_CACHE_PATH]);
    expect(JSON.parse(fs.readFileSync(BASELINE_CACHE_PATH, 'utf8')).functions).toEqual([]);
    expect(core.warning).toHaveBeenCalledWith('The baseline from file (baseline.json) cannot be used: its schema_version is "3.0"; this Action reads 1.0 and 2.0. Every function will show as new.');
  });

  it('leaves a baseline that is not JSON for core to report', async () => {
    fs.writeFileSync('baseline.json', '{"schema_version":');
    Object.defineProperty(github, 'context', { value: { ...github.context, payload: {}, eventName: 'push', ref: 'refs/heads/main' }, writable: true });

    await run();

    expect(output('baseline-source')).toBe('file');
    expect(mockExec.mock.calls[0][1].slice(0, 2)).toEqual(['--baseline', 'baseline.json']);
  });

  describe('require-baseline', () => {
    it.each(['none', 'unusable'])('fails after posting the report when the source is %s', async (source) => {
      mockGetInput.mockImplementation(inputs({ 'require-baseline': 'true' }));
      if (source === 'unusable') fs.writeFileSync('baseline.json', snap({ schema_version: '9' }));
      if (source === 'unusable') Object.defineProperty(github, 'context', { value: { ...github.context, payload: {}, eventName: 'push', ref: 'refs/heads/main' }, writable: true });

      await run();

      expect(mockSetFailed).toHaveBeenCalledWith(`require-baseline is true, but there was no baseline to compare against (baseline-source ${source}). Run the workflow on the default branch to save one, or commit baseline.json.`);
      expect(output('regression_detected')).toBe('false');
      expect(output('result')).toBe('error');
      // The report was still written before the step failed.
      expect(mockCreateComment.mock.calls.length + (mockSetOutput.mock.calls.some(([n]) => n === 'report-path') ? 1 : 0)).toBeGreaterThan(0);
    });

    it('passes with a real baseline', async () => {
      mockGetInput.mockImplementation(inputs({ 'require-baseline': 'true' }));
      restores(`${PREFIX}basesha`, snap());

      await run();

      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it('is off by default and refuses other values', async () => {
      await run();
      expect(mockSetFailed).not.toHaveBeenCalled();

      mockGetInput.mockImplementation(inputs({ 'require-baseline': 'yes' }));
      await run();
      expect(mockSetFailed).toHaveBeenCalledWith('require-baseline must be true or false, not "yes"');
    });
  });

  it('marks the check run neutral for an unusable baseline, as for none', async () => {
    const create = jest.fn().mockResolvedValue({});
    (github.getOctokit as jest.Mock).mockReturnValue({ paginate: mockPaginate, rest: { issues: { createComment: mockCreateComment, updateComment: mockUpdateComment, listComments: mockListComments }, checks: { create } } });
    mockGetInput.mockImplementation(inputs({ 'check-name': 'Budget' }));
    fs.writeFileSync('baseline.json', snap({ schema_version: '0.9' }));
    Object.defineProperty(github, 'context', { value: { ...github.context, payload: {}, eventName: 'push', ref: 'refs/heads/main' }, writable: true });

    await run();

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ conclusion: 'neutral' }));
  });

  it('baselineFacts prefers the recorded commit and ignores times it cannot read', () => {
    fs.writeFileSync('b.json', snap({ commit_sha: 'rec', generated_at: 'yesterday' }));
    expect(baselineFacts({ path: 'b.json', source: 'cache', commit: 'key' })).toEqual({ commit: 'rec', generatedAt: '', ageDays: undefined });
    fs.writeFileSync('c.json', snap({ generated_at: '2026-12-01T00:00:00Z' }));
    expect(baselineFacts({ path: 'c.json', source: 'file' }, Date.parse('2026-12-11T12:00:00Z'))).toEqual({ commit: '', generatedAt: '2026-12-01T00:00:00Z', ageDays: 10 });
  });
});
