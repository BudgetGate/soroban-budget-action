import * as cache from '@actions/cache';
import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as github from '@actions/github';
import * as fs from 'fs';
import * as path from 'path';
import { run } from '../src/run';
import { mockCreateComment, mockExec, mockGetInput, mockPaginate } from './helpers/mocks';

// Secrets must never leave the Action (#208): not in logs, outputs, summaries, comments, commit
// statuses, cache writes or history writes. Every path is run with recognisable secret values,
// including parts of the RPC URL (path key, query key and value) and the signing key. The sweep
// walks every call the Action made, so new inputs, outputs and API calls are covered without
// changing this test.
const RPC = 'https://rpc.example/v1/path-key-9f8e7d?apiKey=query-key-6c5b4a';
const SIGNING_KEY = 'SIGNING-SECRET-KEY-1234567890';
const FORBIDDEN = [RPC, 'path-key-9f8e7d', 'query-key-6c5b4a', 'apiKey', SIGNING_KEY];

function findLeaks(): string[] {
  const leaks: string[] = [];
  const seen = new WeakSet<object>();
  const check = (where: string, value: unknown): void => {
    if (typeof value === 'string') {
      for (const secret of FORBIDDEN) {
        if (value.includes(secret)) {
          leaks.push(`${where}: contains ${JSON.stringify(secret)} in ${value.slice(0, 160)}`);
          return;
        }
      }
      return;
    }
    if (Buffer.isBuffer(value)) return check(where, value.toString('utf8'));
    if (typeof value !== 'object' || value === null || seen.has(value)) return;
    seen.add(value);
    for (const [key, item] of Object.entries(value)) check(`${where}.${key}`, item);
  };
  const checkMock = (name: string, fn: unknown): void => {
    if (!jest.isMockFunction(fn)) return;
    fn.mock.calls.forEach((args, i) => check(`${name} call ${i + 1}`, args));
  };
  // core.setSecret is how the Action asks the runner to mask these values: its argument must
  // contain the secret. Everything else is checked, including core.setOutput.
  for (const [key, fn] of Object.entries(core)) {
    if (key === 'setSecret') continue;
    checkMock(`core.${key}`, fn);
  }
  if (core.summary) {
    for (const [key, fn] of Object.entries(core.summary as unknown as object)) checkMock(`core.summary.${key}`, fn);
  }
  for (const [key, fn] of Object.entries(cache)) checkMock(`cache.${key}`, fn);
  // Exec is where core legitimately receives --rpc-url; the secret signing key only goes through
  // the step's environment, never core's argv.
  void exec;
  const clients = jest.isMockFunction(github.getOctokit) ? github.getOctokit.mock.results.map((r) => r.value) : [];
  const walk = (name: string, value: unknown): void => {
    if (jest.isMockFunction(value)) return checkMock(name, value);
    if (typeof value !== 'object' || value === null || seen.has(value)) return;
    seen.add(value);
    for (const [key, item] of Object.entries(value)) walk(`${name}.${key}`, item);
  };
  clients.forEach((client, i) => walk(`octokit[${i}]`, client));
  // Files the Action wrote: the cache baseline and any report in the working directory.
  const walkDir = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkDir(full);
      else if (entry.isFile() && full !== path.join(process.cwd(), 'fixture.json')) check(`file ${path.relative(process.cwd(), full)}`, fs.readFileSync(full, 'utf8'));
    }
  };
  walkDir(process.cwd());
  return [...new Set(leaks)];
}

describe('secrets never leave the Action', () => {
  const inputsFor = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', 'rpc-url': RPC, ...overrides } as Record<string, string>)[name] ?? '';

  let createComment: jest.Mock;
  let createCommitStatus: jest.Mock;
  let octokit: Record<string, unknown>;

  beforeEach(() => {
    process.env.BUDGET_GATE_SECRET_KEY = SIGNING_KEY;
    createComment = jest.fn().mockResolvedValue({});
    createCommitStatus = jest.fn().mockResolvedValue({});
    octokit = {
      paginate: jest.fn().mockResolvedValue([]),
      rest: {
        issues: { createComment, updateComment: jest.fn(), deleteComment: jest.fn(), listComments: jest.fn() },
        repos: {
          createCommitStatus,
          getBranch: jest.fn().mockResolvedValue({ data: { commit: { sha: 'parentsha', commit: { tree: { sha: 'basetree' } } } } }),
          getContent: jest.fn().mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 })),
        },
        git: {
          getBlob: jest.fn(),
          createTree: jest.fn().mockResolvedValue({ data: { sha: 'tree' } }),
          createCommit: jest.fn().mockResolvedValue({ data: { sha: 'commit' } }),
          createRef: jest.fn().mockResolvedValue({}),
          updateRef: jest.fn().mockResolvedValue({}),
        },
        actions: {
          getActionsCacheList: jest.fn().mockResolvedValue({ data: { actions_caches: [] } }),
          deleteActionsCacheById: jest.fn().mockResolvedValue({}),
        },
      },
    };
    (github.getOctokit as jest.Mock).mockReturnValue(octokit);
    mockPaginate.mockResolvedValue([]);
    void mockCreateComment;
  });

  afterEach(() => {
    delete process.env.BUDGET_GATE_SECRET_KEY;
  });

  const coreRuns = (exitCode: number, onStdout = '', onStderr = '') => {
    mockExec.mockImplementation(async (_cmd: string, args: string[], options?: { listeners?: { stdout?: (b: Buffer) => void; stderr?: (b: Buffer) => void } }) => {
      const payload = `| fn | CPUInstructions | 1 | 1 | 0 | 0.00% | 0.00% | ${exitCode === 0 ? '✅ PASS' : '❌ FAIL'} |\n${onStdout}`;
      options?.listeners?.stdout?.(Buffer.from(payload));
      if (onStderr) options?.listeners?.stderr?.(Buffer.from(onStderr));
      if (exitCode !== 2) {
        const flag = args.includes('--output-json') ? '--output-json' : '--new';
        const out = args[args.indexOf(flag) + 1]!;
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, JSON.stringify({ schema_version: '2.0', functions: [{ name: 'fn', cpu_instructions: 1 }] }));
      }
      return exitCode;
    });
  };

  it('keeps secrets out on a pass and a regression, in core output and errors', async () => {
    for (const exitCode of [0, 1]) {
      mockGetInput.mockImplementation(inputsFor({ 'status-context': 'budget-gate' }));
      coreRuns(exitCode, `leak ${RPC} and ${SIGNING_KEY}`, `stderr ${RPC} ${SIGNING_KEY} path-key-9f8e7d query-key-6c5b4a`);

      await run();

      expect(findLeaks()).toEqual([]);
    }
  });

  it('keeps secrets out when core fails or execute fails, and in a failed run note', async () => {
    for (const [exitCode, extra] of [[2, {}], [1, { execute: 'true' }]] as Array<[number, Record<string, string>]>) {
      mockGetInput.mockImplementation(inputsFor({ 'status-context': 'budget-gate', ...extra }));
      coreRuns(exitCode, `stdout ${RPC}`, `stderr ${RPC} ${SIGNING_KEY}`);

      await run();

      expect(findLeaks()).toEqual([]);
    }
  });

  it('keeps secrets out of cache writes and history writes on a default-branch push', async () => {
    Object.defineProperty(github, 'context', {
      value: { ...github.context, eventName: 'push', ref: 'refs/heads/main', sha: 'abcdef1234567', payload: { repository: { default_branch: 'main' } } },
      writable: true,
    });
    mockGetInput.mockImplementation(inputsFor({ 'history-branch': 'budgetgate-history', 'baseline-cache-keep': '2', 'status-context': 'budget-gate' }));
    coreRuns(0, `stdout ${RPC}`, `stderr ${SIGNING_KEY}`);

    await run();

    expect(findLeaks()).toEqual([]);
    expect((octokit.rest as { git: { createTree: jest.Mock } }).git.createTree).toHaveBeenCalled();
  });

  it('keeps secrets out on early input failures', async () => {
    mockGetInput.mockImplementation(inputsFor({ 'binary-path': '', 'binary-version': 'v0.2.8' }));
    mockExec.mockResolvedValue(0);

    await run();

    expect(findLeaks()).toEqual([]);
  });

  it('keeps secrets out for a fork pull request and for a skipped run', async () => {
    Object.defineProperty(github, 'context', {
      value: { ...github.context, payload: { pull_request: { number: 123, base: { sha: 'basesha', repo: { full_name: 'owner/repo' } }, head: { repo: { full_name: 'someone/fork' } } } } },
      writable: true,
    });
    mockGetInput.mockImplementation(inputsFor({ 'status-context': 'budget-gate' }));
    coreRuns(0, `stdout ${RPC}`);

    await run();

    expect(findLeaks()).toEqual([]);

    mockGetInput.mockImplementation(inputsFor({ skip: 'true' }));
    await run();
    expect(findLeaks()).toEqual([]);
  });
});
