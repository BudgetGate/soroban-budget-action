import * as core from '@actions/core';
import * as github from '@actions/github';
import { COMMENT_MARKER } from '../src/comment';
import { run } from '../src/run';
import { BOT, mockGetInput, mockSetFailed, mockSetOutput, mockExec, mockCreateComment, mockUpdateComment, mockListComments, mockPaginate, mockSummary } from './helpers/mocks';

describe('soroban-budget-action', () => {
  it('creates the report comment with the hidden marker when the PR has none', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' || name === 'comment-id' || name === 'part-name' || name === 'combine-parts' || name === 'expected-parts' || name === 'benchmark-path' || name === 'stale-fixture-note' ? '' : 'default'));
    mockPaginate.mockResolvedValue([{ id: 7, body: 'Looks good to me' }]);
    mockExec.mockResolvedValue(0);

    await run();

    expect(mockPaginate).toHaveBeenCalledWith(mockListComments, {
      owner: 'test-owner', repo: 'test-repo', issue_number: 123, per_page: 100,
    });
    expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
      issue_number: 123,
      body: expect.stringMatching(new RegExp('^' + COMMENT_MARKER)),
    }));
    expect(mockUpdateComment).not.toHaveBeenCalled();
  });

  it('updates the existing report comment instead of posting a new one', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' || name === 'comment-id' || name === 'part-name' || name === 'combine-parts' || name === 'expected-parts' || name === 'benchmark-path' || name === 'stale-fixture-note' ? '' : 'default'));
    mockPaginate.mockResolvedValue([
      { id: 7, body: 'Looks good to me' },
      { id: 42, user: BOT, body: `${COMMENT_MARKER}
### 📊 Soroban Resource Budget Report

old report` },
    ]);
    mockExec.mockImplementation(async (cmd, args, options) => {
      if (options && options.listeners && options.listeners.stdout) {
        options.listeners.stdout(Buffer.from('new report'));
      }
      return 0;
    });

    await run();

    expect(mockUpdateComment).toHaveBeenCalledWith({
      owner: 'test-owner',
      repo: 'test-repo',
      comment_id: 42,
      body: expect.stringContaining('new report'),
    });
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it('does not update a marker comment that someone else wrote', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' || name === 'comment-id' || name === 'part-name' || name === 'combine-parts' || name === 'expected-parts' || name === 'benchmark-path' || name === 'stale-fixture-note' ? '' : 'default'));
    mockPaginate.mockResolvedValue([{ id: 9, user: { login: 'mallory', type: 'User' }, body: `${COMMENT_MARKER} not a report` }]);
    mockExec.mockResolvedValue(0);

    await run();

    expect(mockUpdateComment).not.toHaveBeenCalled();
    expect(mockCreateComment).toHaveBeenCalledTimes(1);
  });

  it('updates the comment of the user behind a personal token', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' || name === 'comment-id' || name === 'part-name' || name === 'combine-parts' || name === 'expected-parts' || name === 'benchmark-path' || name === 'stale-fixture-note' ? '' : 'default'));
    const getAuthenticated = jest.fn().mockResolvedValue({ data: { login: 'maintainer' } });
    (github.getOctokit as jest.Mock).mockReturnValue({
      paginate: mockPaginate,
      rest: { issues: { createComment: mockCreateComment, updateComment: mockUpdateComment, listComments: mockListComments }, users: { getAuthenticated } },
    });
    mockPaginate.mockResolvedValue([
      { id: 8, user: BOT, body: `${COMMENT_MARKER} another bot` },
      { id: 42, user: { login: 'maintainer', type: 'User' }, body: `${COMMENT_MARKER} old report` },
    ]);
    mockExec.mockResolvedValue(0);

    await run();

    expect(mockUpdateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 42 }));
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it.each([
    ['passes', 0, false],
    ['still fails on a regression', 1, true],
  ])('only warns when the comment cannot be posted (fork PR) and %s', async (_label, exitCode, fails) => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' || name === 'comment-id' || name === 'part-name' || name === 'combine-parts' || name === 'expected-parts' || name === 'benchmark-path' || name === 'stale-fixture-note' ? '' : 'default'));
    mockCreateComment.mockRejectedValue(Object.assign(new Error('Resource not accessible by integration'), { status: 403 }));
    mockExec.mockImplementation(async (cmd, args, options) => {
      options?.listeners?.stdout?.(Buffer.from('| f | CPUInstructions |'));
      return exitCode;
    });

    await run();

    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Could not post the report as a PR comment'));
    expect(mockSummary.addRaw).toHaveBeenCalledWith(expect.stringContaining('| f | CPUInstructions |'));
    expect(mockSummary.write).toHaveBeenCalled();
    if (fails) {
      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('Resource cost regression detected'));
    } else {
      expect(mockSetFailed).not.toHaveBeenCalled();
    }
  });

  it('writes the failed-run note, without core\'s stderr, to the job summary after a core error', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' || name === 'comment-id' || name === 'part-name' || name === 'combine-parts' || name === 'expected-parts' || name === 'benchmark-path' || name === 'stale-fixture-note' ? '' : 'default'));
    mockExec.mockImplementation(async (cmd, args, options) => {
      options?.listeners?.stderr?.(Buffer.from('Error reading network caps from https://rpc.example/key-123'));
      return 2;
    });

    await run();

    const summary: string = mockSummary.addRaw.mock.calls[0][0];
    expect(summary).toContain('**The latest run failed:**');
    expect(summary).not.toContain('key-123');
  });

  it('writes the report to the job summary outside a pull request too', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' || name === 'comment-id' || name === 'part-name' || name === 'combine-parts' || name === 'expected-parts' || name === 'benchmark-path' || name === 'stale-fixture-note' ? '' : 'default'));
    Object.defineProperty(github, 'context', {
      value: { payload: {}, repo: { owner: 'test-owner', repo: 'test-repo' } },
      writable: true,
    });
    mockExec.mockImplementation(async (cmd, args, options) => {
      options?.listeners?.stdout?.(Buffer.from('the report'));
      return 0;
    });

    await run();

    expect(mockSummary.addRaw).toHaveBeenCalledWith(expect.stringContaining('the report'));
  });

  it('replaces an earlier report with the failed-run note when core fails', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' || name === 'comment-id' || name === 'part-name' || name === 'combine-parts' || name === 'expected-parts' || name === 'benchmark-path' || name === 'stale-fixture-note' ? '' : 'default'));
    mockPaginate.mockResolvedValue([{ id: 42, user: BOT, body: `${COMMENT_MARKER}
![BudgetGate Status](https://img.shields.io/badge/BudgetGate-Passing-success)
old report` }]);
    mockExec.mockResolvedValue(2);

    await run();

    expect(mockUpdateComment).toHaveBeenCalledWith({
      owner: 'test-owner',
      repo: 'test-repo',
      comment_id: 42,
      body: expect.stringContaining('**The latest run failed:**'),
    });
    const body: string = mockUpdateComment.mock.calls[mockUpdateComment.mock.calls.length - 1][0].body;
    expect(body).not.toContain('old report');
    expect(body).not.toContain('Passing');
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it('still fails with core\'s error when the failed-run comment cannot be posted', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' || name === 'comment-id' || name === 'part-name' || name === 'combine-parts' || name === 'expected-parts' || name === 'benchmark-path' || name === 'stale-fixture-note' ? '' : 'default'));
    mockPaginate.mockRejectedValue(new Error('Resource not accessible by integration'));
    mockExec.mockResolvedValue(2);

    await run();

    expect(mockSetFailed).toHaveBeenCalledTimes(1);
    expect(mockSetFailed).toHaveBeenCalledWith('soroban-budget-core failed with exit code 2: no error output');
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Could not update the PR comment'));
  });

  it('does not comment after a core failure outside a pull request', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' || name === 'comment-id' || name === 'part-name' || name === 'combine-parts' || name === 'expected-parts' || name === 'benchmark-path' || name === 'stale-fixture-note' ? '' : 'default'));
    Object.defineProperty(github, 'context', {
      value: { payload: {}, repo: { owner: 'test-owner', repo: 'test-repo' }, serverUrl: 'https://github.com', runId: 987 },
      writable: true,
    });
    mockExec.mockResolvedValue(2);

    await run();

    expect(mockPaginate).not.toHaveBeenCalled();
    expect(mockCreateComment).not.toHaveBeenCalled();
    expect(mockSetFailed).toHaveBeenCalledWith('soroban-budget-core failed with exit code 2: no error output');
  });

  it('skips comment creation when not in a PR context', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'working-directory' || name === 'comment-id' || name === 'part-name' || name === 'combine-parts' || name === 'expected-parts' || name === 'benchmark-path' || name === 'stale-fixture-note' ? '' : 'default'));
    
    // Remove PR context
    Object.defineProperty(github, 'context', {
      value: {
        payload: {},
        repo: { owner: 'test-owner', repo: 'test-repo' },
      },
      writable: true,
    });

    mockExec.mockResolvedValue(0);

    await run();

    expect(mockCreateComment).not.toHaveBeenCalled();
    expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'false');
  });
});

describe('reportContent', () => {
  const { reportContent } = jest.requireActual('../src/comment') as typeof import('../src/comment');
  const result = '<!-- budgetgate-report -->\n### 📊 Soroban Resource Budget Report\n\n| a | b |';
  const footer = (run: string) => `*Generated by BudgetGate* · commit \`abc1234\` · [workflow run](${run}) · core 0.2.8 · 2026-12-18T06:00:00Z`;
  const history = '<details><summary>Recent runs</summary>\n\n| Commit | CPU | Result |\n\n</details>\n<!-- budgetgate-pr-history:[] -->';

  it('ignores the footer, the recent runs and the in-progress note', () => {
    const before = `> ⏳ A newer commit (\`abc1234\`) is being measured. [workflow run](https://x/1)\n\n${result}\n\n${history}\n\n${footer('https://x/1')}`;
    const after = `${result}\n\n${history.replace('[]', '[{}]')}\n\n${footer('https://x/2')}`;
    expect(reportContent(before)).toBe(reportContent(after));
  });

  it('still sees a changed result', () => {
    expect(reportContent(`${result}\n\n${footer('https://x/1')}`)).not.toBe(reportContent(`${result} c |\n\n${footer('https://x/1')}`));
  });
});
