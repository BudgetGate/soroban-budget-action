import * as core from '@actions/core';
import * as fs from 'fs';
import * as github from '@actions/github';
import { COMMENT_MARKER } from '../src/comment';
import { run } from '../src/run';
import { BOT, mockGetInput, mockSetFailed, mockSetOutput, mockExec, mockCreateComment, mockUpdateComment, mockListComments, mockPaginate, mockSummary } from './helpers/mocks';

describe('soroban-budget-action', () => {
  it('creates the report comment with the hidden marker when the PR has none', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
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
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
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
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
    mockPaginate.mockResolvedValue([{ id: 9, user: { login: 'mallory', type: 'User' }, body: `${COMMENT_MARKER} not a report` }]);
    mockExec.mockResolvedValue(0);

    await run();

    expect(mockUpdateComment).not.toHaveBeenCalled();
    expect(mockCreateComment).toHaveBeenCalledTimes(1);
  });

  it('updates the comment of the user behind a personal token', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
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
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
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
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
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
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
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
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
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
    const body: string = mockUpdateComment.mock.calls[0][0].body;
    expect(body).not.toContain('old report');
    expect(body).not.toContain('Passing');
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it('still fails with core\'s error when the failed-run comment cannot be posted', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
    mockPaginate.mockRejectedValue(new Error('Resource not accessible by integration'));
    mockExec.mockResolvedValue(2);

    await run();

    expect(mockSetFailed).toHaveBeenCalledTimes(1);
    expect(mockSetFailed).toHaveBeenCalledWith('soroban-budget-core failed with exit code 2: no error output');
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Could not update the PR comment'));
  });

  it('does not comment after a core failure outside a pull request', async () => {
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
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
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
    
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

  it('keeps one report per comment id and deletes older duplicates from the same author', async () => {
    const deleteComment = jest.fn().mockResolvedValue({});
    (github.getOctokit as jest.Mock).mockReturnValue({
      paginate: mockPaginate,
      rest: { issues: { createComment: mockCreateComment, updateComment: mockUpdateComment, listComments: mockListComments, deleteComment } },
    });
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? '' : 'default'));
    mockPaginate.mockResolvedValue([
      { id: 10, user: BOT, created_at: '2026-12-01T00:00:00Z', body: `${COMMENT_MARKER}\nold report` },
      { id: 11, user: BOT, created_at: '2026-12-02T00:00:00Z', body: `${COMMENT_MARKER}\nnewer report` },
      { id: 12, user: { login: 'mallory', type: 'User' }, body: `${COMMENT_MARKER}\nsomeone else` },
    ]);
    mockExec.mockResolvedValue(0);

    await run();

    expect(mockUpdateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 11 }));
    expect(deleteComment).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', comment_id: 10 });
    expect(deleteComment).toHaveBeenCalledTimes(1);
  });

  it('keeps separate comments for separate comment ids on one pull request', async () => {
    (github.getOctokit as jest.Mock).mockReturnValue({
      paginate: mockPaginate,
      rest: { issues: { createComment: mockCreateComment, updateComment: mockUpdateComment, listComments: mockListComments, deleteComment: jest.fn() } },
    });
    mockGetInput.mockImplementation((name: string) => (name === 'execute' ? 'false' : name === 'comment-id' ? 'linux' : 'default'));
    mockPaginate.mockResolvedValue([
      { id: 21, user: BOT, body: '<!-- budgetgate-report:windows -->\nwindows report' },
    ]);
    mockExec.mockResolvedValue(0);

    await run();

    expect(mockUpdateComment).not.toHaveBeenCalled();
    expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringMatching(/^<!-- budgetgate-report:linux -->/),
    }));
  });

  it('posts a fork report through post-comment and strips markers from the artifact', async () => {
    const deleteComment = jest.fn().mockResolvedValue({});
    (github.getOctokit as jest.Mock).mockReturnValue({
      paginate: mockPaginate,
      rest: { issues: { createComment: mockCreateComment, updateComment: mockUpdateComment, listComments: mockListComments, deleteComment } },
    });
    Object.defineProperty(github, 'context', {
      value: {
        payload: { workflow_run: { pull_requests: [] } },
        repo: { owner: 'test-owner', repo: 'test-repo' },
        serverUrl: 'https://github.com',
        runId: 987,
      },
      writable: true,
    });
    mockGetInput.mockImplementation((name: string) => ({
      'github-token': 'fake-token',
      'post-comment': 'true',
      'report-path': 'report.md',
      'pr-number': '55',
      'comment-id': '',
    } as Record<string, string>)[name] ?? '');
    fs.writeFileSync('report.md', `${COMMENT_MARKER}\n<!-- budgetgate-report:evil -->\n### Fork report\n`);
    mockPaginate.mockResolvedValue([]);

    await run();

    expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({ issue_number: 55 }));
    const body: string = mockCreateComment.mock.calls[0][0].body;
    expect(body.startsWith(`${COMMENT_MARKER}\n`)).toBe(true);
    expect(body).not.toContain('budgetgate-report:evil');
    expect(body).toContain('### Fork report');
  });

  it('rejects a fork report when pr-number does not match the workflow run pull request', async () => {
    (github.getOctokit as jest.Mock).mockReturnValue({
      paginate: mockPaginate,
      rest: { issues: { createComment: mockCreateComment, updateComment: mockUpdateComment, listComments: mockListComments } },
    });
    Object.defineProperty(github, 'context', {
      value: {
        payload: { workflow_run: { pull_requests: [{ number: 9 }] } },
        repo: { owner: 'test-owner', repo: 'test-repo' },
        serverUrl: 'https://github.com',
        runId: 987,
      },
      writable: true,
    });
    mockGetInput.mockImplementation((name: string) => ({
      'github-token': 'fake-token',
      'post-comment': 'true',
      'report-path': 'report.md',
      'pr-number': '55',
      'comment-id': '',
    } as Record<string, string>)[name] ?? '');
    fs.writeFileSync('report.md', 'report');

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('does not match'));
    expect(mockCreateComment).not.toHaveBeenCalled();
  });
});
