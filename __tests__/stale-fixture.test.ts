import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as github from '@actions/github';
import { run } from '../src/run';
import { MEASURE_EACH_COMMIT_URL } from '../src/stale-fixture';
import { mockCreateComment, mockExec, mockGetInput, mockPaginate, mockSetFailed, mockSummary } from './helpers/mocks';

// A note when a pull request changes Rust code but the committed fixture still calls an old
// deployment (#213).
describe('stale-fixture-note', () => {
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'fixture-path': 'budget/fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  const NOTE = '> **The new code was probably not measured:** this pull request changes Rust files, but the fixture `budget/fixture.json` is committed and unchanged.';
  const listFiles = jest.fn();
  const comment = () => mockCreateComment.mock.calls[0][0].body as string;

  // git tracks the fixture unless a test says otherwise.
  const tracked = (yes: boolean) =>
    (exec.getExecOutput as jest.Mock).mockImplementation(async (_cmd: string, args: string[]) =>
      yes && args[0] === 'ls-files' && args[args.length - 1] === 'budget/fixture.json'
        ? { exitCode: 0, stdout: 'budget/fixture.json\n', stderr: '' }
        : { exitCode: 1, stdout: '', stderr: '' });
  // The PR's changed files come from pulls.listFiles; other paginate calls (comments) find nothing.
  const changed = (...filenames: string[]) =>
    mockPaginate.mockImplementation(async (method: unknown) => (method === listFiles ? filenames.map((filename) => ({ filename })) : []));

  beforeEach(() => {
    const base = (github.getOctokit as jest.Mock)();
    (github.getOctokit as jest.Mock).mockReturnValue({ ...base, rest: { ...base.rest, pulls: { listFiles } } });
    tracked(true);
    mockExec.mockResolvedValue(0);
    // The Action checks that the fixture exists before running core (#68).
    fs.mkdirSync('budget', { recursive: true });
    fs.writeFileSync('budget/fixture.json', '{}');
  });

  it('adds the note with a link when Rust files change and the committed fixture does not', async () => {
    changed('contracts/token/src/lib.rs', 'README.md');
    mockGetInput.mockImplementation(inputs());

    await run();

    expect(comment()).toContain(NOTE);
    expect(comment()).toContain(`[Measure each commit's contract code](${MEASURE_EACH_COMMIT_URL})`);
    expect(mockSummary.addRaw).toHaveBeenCalledWith(expect.stringContaining(NOTE));
  });

  it('does not change the result', async () => {
    changed('src/lib.rs');
    mockGetInput.mockImplementation(inputs());

    for (const exitCode of [0, 1]) {
      jest.clearAllMocks();
      mockExec.mockResolvedValue(exitCode);
      await run();
      expect(mockSetFailed.mock.calls.length > 0).toBe(exitCode === 1);
    }
  });

  it.each([
    ['the fixture changed too', ['src/lib.rs', 'budget/fixture.json']],
    ['the fixture was renamed from its old path', []],
    ['no Rust file changed', ['README.md', 'Cargo.toml']],
  ])('has no note when %s', async (_case, files) => {
    if (files.length) {
      changed(...files);
    } else {
      mockPaginate.mockImplementation(async (method: unknown) => (method === listFiles ? [{ filename: 'src/lib.rs' }, { filename: 'other.json', previous_filename: 'budget/fixture.json' }] : []));
    }
    mockGetInput.mockImplementation(inputs());

    await run();

    expect(comment()).not.toContain('probably not measured');
  });

  it('never notes a fixture written during the job', async () => {
    tracked(false);
    fs.writeFileSync('budget/fixture.json', '[]');
    changed('src/lib.rs');
    mockGetInput.mockImplementation(inputs());

    await run();

    expect(comment()).not.toContain('probably not measured');
    expect(listFiles).not.toHaveBeenCalled();
  });

  it('is off with stale-fixture-note: false', async () => {
    changed('src/lib.rs');
    mockGetInput.mockImplementation(inputs({ 'stale-fixture-note': 'false' }));

    await run();

    expect(comment()).not.toContain('probably not measured');
  });

  it('ignores a failure to list the changed files, with a log line', async () => {
    mockPaginate.mockImplementation(async (method: unknown) => {
      if (method === listFiles) throw new Error('Resource not accessible by integration');
      return [];
    });
    mockGetInput.mockImplementation(inputs());

    await run();

    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Could not list the files this pull request changes, so the check for a stale fixture is skipped'));
    expect(comment()).not.toContain('probably not measured');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('only runs on pull requests', async () => {
    Object.defineProperty(github, 'context', { value: { ...github.context, eventName: 'push', payload: {} }, writable: true });
    changed('src/lib.rs');
    mockGetInput.mockImplementation(inputs());

    await run();

    expect(listFiles).not.toHaveBeenCalled();
    expect(mockSummary.addRaw).toHaveBeenCalledWith(expect.not.stringContaining('probably not measured'));
  });
});
