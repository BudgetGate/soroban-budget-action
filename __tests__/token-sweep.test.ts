import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as github from '@actions/github';
import * as fs from 'fs';
import { run } from '../src/run';
import { findTokenLeaks } from './helpers/token-sweep';
import { mockCreateComment, mockExec, mockGetInput, mockPaginate, mockSetFailed, mockUpdateComment, mockListComments } from './helpers/mocks';

// The token sweep that runs after every test (#70), shown to catch a leak, and run against the
// paths most likely to echo inputs: errors, failed comments and history writes.
describe('token sweep', () => {
  const TOKEN = 'ghp_adversarialTokenValue0123456789';
  // Every input set to something, so an echo of the wrong input would show.
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({
      'github-token': TOKEN, 'fixture-path': 'fixture.json', 'binary-path': './budget-core', 'rpc-url': 'https://rpc.example',
      'baseline-path': 'baseline.json', 'history-branch': 'budgetgate-history', 'regression-label': 'budget-regression',
      'check-name': 'Budget Gate', 'override-label': 'budget-approved', ...overrides,
    } as Record<string, string>)[name] ?? '';

  // Clears what a test planted, so the sweep after it does not report it.
  afterEach(() => jest.clearAllMocks());

  it('finds a token in a log line, an output and a failure message', () => {
    core.info(`token is ${TOKEN}`);
    core.setOutput('x', TOKEN);
    core.setFailed(`failed with ${TOKEN}`);

    const leaks = findTokenLeaks(TOKEN);
    expect(leaks).toHaveLength(3);
    expect(leaks).toEqual(expect.arrayContaining([
      expect.stringMatching(/^core\.info call 1/),
      expect.stringMatching(/^core\.setFailed call 1/),
      expect.stringMatching(/^core\.setOutput call 1/),
    ]));
  });

  it('finds a token in core\'s argv', async () => {
    // A fixture path that carries the token stands in for any route by which it reaches argv.
    fs.writeFileSync(`${TOKEN}.json`, '{}');
    mockGetInput.mockImplementation(inputs({ 'fixture-path': `${TOKEN}.json` }));
    mockExec.mockResolvedValue(0);

    await run();

    expect(findTokenLeaks(TOKEN)).toEqual(expect.arrayContaining([expect.stringMatching(/^exec\.exec call \d+\.1\.\d+: /)]));
  });

  it('finds a token in a comment body and in base64 file content, but not in getOctokit', async () => {
    const createOrUpdateFileContents = jest.fn();
    (github.getOctokit as jest.Mock).mockReturnValue({ rest: { issues: { createComment: mockCreateComment }, repos: { createOrUpdateFileContents } } });
    const client = github.getOctokit(TOKEN);
    await client.rest.issues.createComment({ owner: 'o', repo: 'r', issue_number: 1, body: `oops ${TOKEN}` });
    await client.rest.repos.createOrUpdateFileContents({ owner: 'o', repo: 'r', path: 'history.json', message: 'm', content: Buffer.from(`{"t":"${TOKEN}"}`).toString('base64') });

    expect(findTokenLeaks(TOKEN)).toEqual([
      expect.stringMatching(/^octokit\[0\]\.rest\.issues\.createComment call 1/),
      expect.stringMatching(/^octokit\[0\]\.rest\.repos\.createOrUpdateFileContents call 1.*\(base64\)/),
    ]);
  });

  describe('runs that must not leak', () => {
    beforeEach(() => {
      fs.writeFileSync('baseline.json', '{"schema_version":"2.0","functions":[]}');
    });

    it.each([
      ['an invalid input', { comment: 'sometimes' }, 0],
      ['core failing (the failed-run comment and its run URL)', {}, 2],
      ['a regression', {}, 1],
      ['a missing fixture', { 'fixture-path': 'missing.json' }, 0],
    ])('%s', async (_label, overrides, exitCode) => {
      mockGetInput.mockImplementation(inputs(overrides));
      mockExec.mockImplementation(async (_cmd: string, _args: string[], options: { listeners: { stderr: (b: Buffer) => void } }) => {
        options.listeners.stderr(Buffer.from('core: something went wrong'));
        return exitCode;
      });

      await run();

      expect(findTokenLeaks(TOKEN)).toEqual([]);
      if ((github.getOctokit as jest.Mock).mock.calls.length) {
        expect((github.getOctokit as jest.Mock).mock.calls.every((c) => c[0] === TOKEN)).toBe(true);
      }
    });

    it('a comment and a history write that both fail on a push', async () => {
      Object.defineProperty(github, 'context', {
        value: { payload: { repository: { default_branch: 'main' }, before: 'prevsha' }, repo: { owner: 'o', repo: 'r' }, sha: 'headsha', ref: 'refs/heads/main', eventName: 'push', serverUrl: 'https://github.com', runId: 1 },
        writable: true,
      });
      const failing = (message: string) => jest.fn().mockRejectedValue(Object.assign(new Error(message), { status: 403 }));
      (github.getOctokit as jest.Mock).mockReturnValue({
        paginate: mockPaginate,
        rest: {
          issues: { createComment: mockCreateComment, updateComment: mockUpdateComment, listComments: mockListComments },
          repos: { getBranch: failing('Resource not accessible by integration'), getContent: failing('Bad credentials') },
          checks: { create: failing('Resource not accessible by integration') },
        },
      });
      mockGetInput.mockImplementation(inputs());
      mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
        fs.writeFileSync(args[args.indexOf('--output-json') + 1] ?? 'new.json', '{"schema_version":"2.0","functions":[]}');
        return 0;
      });

      await run();

      expect(core.warning).toHaveBeenCalled();
      expect(findTokenLeaks(TOKEN)).toEqual([]);
    });
  });

  it('is clean for the exec mock of git, which also runs', async () => {
    mockGetInput.mockImplementation(inputs());
    mockExec.mockResolvedValue(0);

    await run();

    expect((exec.getExecOutput as jest.Mock).mock.calls.length).toBeGreaterThan(0);
    expect(findTokenLeaks(TOKEN)).toEqual([]);
    expect(mockSetFailed).not.toHaveBeenCalled();
  });
});
