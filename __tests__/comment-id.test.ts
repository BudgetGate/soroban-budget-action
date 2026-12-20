import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import { BOT, mockGetInput, mockSetFailed, mockExec, mockCreateComment, mockUpdateComment, mockDeleteComment, mockListComments, mockPaginate } from './helpers/mocks';
import { commentHeading, commentMarker, failedRunComment, markCommentInProgress, reportChanged, validateCommentId } from '../src/comment';
import { run } from '../src/run';

const baseInputs = (overrides: Record<string, string> = {}) => (name: string) =>
  ({
    'github-token': 'fake-token',
    execute: 'false',
    'working-directory': '',
    'comment-id': '',
    'post-comment': '',
    'report-path': '',
    'pr-number': '',
    ...overrides,
  } as Record<string, string>)[name] ?? '';

describe('comment-id', () => {
  it('keeps the original marker without an id and validates ids', () => {
    expect(commentMarker('')).toBe('<!-- budgetgate-report -->');
    expect(commentMarker(undefined)).toBe('<!-- budgetgate-report -->');
    expect(commentMarker('contract-a')).toBe('<!-- budgetgate-report:contract-a -->');
    expect(commentHeading('contract-a')).toBe('### 📊 Soroban Resource Budget Report: contract-a');
    expect(validateCommentId(' a.b_c-1 ')).toBe('a.b_c-1');
    expect(() => validateCommentId('bad id')).toThrow('comment-id must contain only');
    expect(() => validateCommentId('x-->y')).toThrow('comment-id must contain only');
  });

  it('creates a comment with the marker and heading for its comment-id without touching another id', async () => {
    mockGetInput.mockImplementation(baseInputs({ 'comment-id': 'contract-a' }));
    mockPaginate.mockResolvedValue([{ id: 7, user: BOT, body: '<!-- budgetgate-report:contract-b -->\nold' }]);
    mockExec.mockResolvedValue(0);

    await run();

    expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
      issue_number: 123,
      body: expect.stringMatching(/^<!-- budgetgate-report:contract-a -->\n\*\*[^\n]*Budget Gate: [^\n]*\n\n### 📊 Soroban Resource Budget Report: contract-a\n/),
    }));
    expect(mockUpdateComment).not.toHaveBeenCalled();
  });

  it('updates only its own comment-id and leaves the default comment alone', async () => {
    mockGetInput.mockImplementation(baseInputs({ 'comment-id': 'contract-a' }));
    mockPaginate.mockResolvedValue([
      { id: 10, user: BOT, created_at: '2026-12-01T00:00:00Z', body: '<!-- budgetgate-report -->\nold default' },
      { id: 20, user: BOT, created_at: '2026-12-02T00:00:00Z', body: '<!-- budgetgate-report:contract-a -->\nold a' },
    ]);
    mockExec.mockResolvedValue(0);

    await run();

    expect(mockUpdateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 20 }));
    const updates = mockUpdateComment.mock.calls.map((c) => c[0].comment_id);
    expect(updates.every((id) => id === 20)).toBe(true);
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it('rejects a comment-id that could break out of the HTML comment', async () => {
    mockGetInput.mockImplementation(baseInputs({ 'comment-id': 'bad id' }));
    mockExec.mockResolvedValue(0);

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('comment-id must contain only'));
    expect(mockExec).not.toHaveBeenCalled();
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it('removes older duplicate comments from the same identity and keeps the newest', async () => {
    mockGetInput.mockImplementation(baseInputs());
    mockPaginate.mockResolvedValue([
      { id: 10, user: BOT, created_at: '2026-12-01T00:00:00Z', body: '<!-- budgetgate-report -->\nold' },
      { id: 12, user: { login: 'mallory', type: 'User' }, created_at: '2026-12-02T00:00:00Z', body: '<!-- budgetgate-report -->\nnot ours' },
      { id: 20, user: BOT, created_at: '2026-12-03T00:00:00Z', body: '<!-- budgetgate-report -->\nnewest' },
    ]);
    mockExec.mockResolvedValue(0);

    await run();

    expect(mockUpdateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 20 }));
    expect(mockDeleteComment).toHaveBeenCalledTimes(1);
    expect(mockDeleteComment).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', comment_id: 10 });
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it('only warns when removing a duplicate comment fails', async () => {
    mockGetInput.mockImplementation(baseInputs());
    mockPaginate.mockResolvedValue([
      { id: 10, user: BOT, created_at: '2026-12-01T00:00:00Z', body: '<!-- budgetgate-report -->\nold' },
      { id: 20, user: BOT, created_at: '2026-12-02T00:00:00Z', body: '<!-- budgetgate-report -->\nnew' },
    ]);
    mockDeleteComment.mockRejectedValue(new Error('forbidden'));
    mockExec.mockResolvedValue(0);

    await run();

    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Could not remove duplicate PR comment 10'));
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('marks the in-progress comment for the matching comment-id', async () => {
    mockPaginate.mockResolvedValue([
      { id: 1, user: BOT, body: '<!-- budgetgate-report -->\ndefault' },
      { id: 2, user: BOT, body: '<!-- budgetgate-report:a -->\nold a' },
    ]);

    await markCommentInProgress('fake-token', { commitSha: 'abcdef123456' }, 'a');

    expect(mockUpdateComment).toHaveBeenCalledTimes(1);
    expect(mockUpdateComment).toHaveBeenCalledWith(expect.objectContaining({
      comment_id: 2,
      body: expect.stringMatching(/^> ⏳ A newer commit \(`abcdef1`\)[\s\S]*<!-- budgetgate-report:a -->/),
    }));
  });

  it('checks reportChanged against the matching comment-id', async () => {
    const result = '<!-- budgetgate-report:a -->\n### 📊 Soroban Resource Budget Report: a\n\n| f | 1 |';
    mockPaginate.mockResolvedValue([
      { id: 1, user: BOT, body: '<!-- budgetgate-report:b -->\n### 📊 Soroban Resource Budget Report: b\n\n| f | 1 |' },
      { id: 2, user: BOT, body: `${result}\n\n*Generated by BudgetGate* · old` },
    ]);

    await expect(reportChanged('fake-token', result, 'a')).resolves.toBe(false);
    await expect(reportChanged('fake-token', result.replace('| f | 1 |', '| f | 2 |'), 'a')).resolves.toBe(true);
  });

  it('uses the comment-id marker and heading in the failed-run comment', () => {
    const text = failedRunComment(2, { commitSha: 'abcdef123456' }, 'contract-a');

    expect(text).toMatch(/^<!-- budgetgate-report:contract-a -->\n\*\*[^\n]*Budget Gate: [^\n]*\n\n### 📊 Soroban Resource Budget Report: contract-a\n/);
    expect(text).toContain('**The latest run failed:**');
  });

  it('reads previous PR history from the comment with the matching comment-id', async () => {
    mockGetInput.mockImplementation(baseInputs({ 'comment-id': 'contract-a' }));
    mockPaginate.mockResolvedValue([
      {
        id: 10,
        user: BOT,
        body: '<!-- budgetgate-report -->\n### 📊 Soroban Resource Budget Report\n\nold\n<!-- budgetgate-pr-history:[{"commit":"1111111","cpu":1,"result":"pass"}] -->',
      },
      {
        id: 20,
        user: BOT,
        body: '<!-- budgetgate-report:contract-a -->\n### 📊 Soroban Resource Budget Report: contract-a\n\nold a\n<!-- budgetgate-pr-history:[{"commit":"2222222","cpu":2,"result":"fail"}] -->',
      },
    ]);
    mockExec.mockImplementation(async (cmd, args, options) => {
      fs.writeFileSync('new.json', '{"schema_version":"2.0","functions":[{"name":"f","cpu_instructions":3}]}');
      options?.listeners?.stdout?.(Buffer.from('| f | 3 |'));
      return 0;
    });

    await run();

    const lastUpdate = mockUpdateComment.mock.calls[mockUpdateComment.mock.calls.length - 1][0];
    expect(lastUpdate.comment_id).toBe(20);
    expect(lastUpdate.body).toContain('2222222');
    expect(lastUpdate.body).not.toContain('1111111');
  });

  it('writes the report to report-path in measure mode', async () => {
    mockGetInput.mockImplementation(baseInputs({ 'report-path': 'budgetgate-report.md' }));
    mockExec.mockImplementation(async (cmd, args, options) => {
      options?.listeners?.stdout?.(Buffer.from('| f | 123 |'));
      return 0;
    });

    await run();

    const file = fs.readFileSync('budgetgate-report.md', 'utf8');
    expect(file).toMatch(/^<!-- budgetgate-report -->\n\*\*[^\n]*Budget Gate: [^\n]*\n\n### 📊 Soroban Resource Budget Report\n/);
    expect(file).toContain('| f | 123 |');
  });

  it('writes the failed-run report to report-path too', async () => {
    mockGetInput.mockImplementation(baseInputs({ 'report-path': 'budgetgate-report.md', 'comment-id': 'contract-a' }));
    mockExec.mockResolvedValue(2);

    await run();

    const file = fs.readFileSync('budgetgate-report.md', 'utf8');
    expect(file).toMatch(/^<!-- budgetgate-report:contract-a -->\n\*\*[^\n]*Budget Gate: [^\n]*\n\n### 📊 Soroban Resource Budget Report: contract-a\n/);
    expect(file).toContain('**The latest run failed:**');
  });
});

describe('post-comment from workflow_run', () => {
  const workflowRunContext = (overrides: Record<string, any> = {}) => {
    Object.defineProperty(github, 'context', {
      value: {
        payload: {
          workflow_run: {
            id: 555,
            head_sha: 'deadbeef',
            head_branch: 'feature-x',
            head_repository: { full_name: 'fork-owner/repo' },
            pull_requests: [],
            ...overrides,
          },
        },
        repo: { owner: 'test-owner', repo: 'test-repo' },
        sha: 'deadbeef',
        ref: 'refs/heads/main',
        serverUrl: 'https://github.com',
        runId: 987,
      },
      writable: true,
    });
  };
  const mockOctokit = (prs: unknown[], associated: unknown[] = []) => {
    const list = jest.fn().mockResolvedValue({ data: prs });
    const listAssociated = jest.fn().mockResolvedValue({ data: associated });
    (github.getOctokit as jest.Mock).mockReturnValue({
      paginate: mockPaginate,
      rest: {
        pulls: { list },
        repos: { listPullRequestsAssociatedWithCommit: listAssociated },
        issues: {
          createComment: mockCreateComment,
          updateComment: mockUpdateComment,
          deleteComment: mockDeleteComment,
          listComments: mockListComments,
        },
      },
    });
    return { list, listAssociated };
  };
  const writeArtifact = () => {
    fs.writeFileSync('artifact.md', [
      '<!-- budgetgate-report:evil -->',
      '### 📊 Soroban Resource Budget Report: evil',
      '',
      '| f | 100 |',
      '<!-- budgetgate-pr-history:[] -->',
    ].join('\n'));
  };

  it('finds the pull request through GitHub data for an empty workflow_run.pull_requests and strips artifact markers', async () => {
    workflowRunContext();
    const { list } = mockOctokit([{ number: 77, state: 'open', head: { ref: 'feature-x', repo: { full_name: 'fork-owner/repo' } } }]);
    writeArtifact();
    mockGetInput.mockImplementation(baseInputs({
      'post-comment': 'true',
      'report-path': 'artifact.md',
      'pr-number': '77',
      'comment-id': 'fork-run',
    }));

    await run();

    expect(list).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', state: 'open', head: 'fork-owner:feature-x', per_page: 100 });
    expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({
      owner: 'test-owner',
      repo: 'test-repo',
      issue_number: 77,
      body: expect.stringMatching(/^<!-- budgetgate-report:fork-run -->\n### 📊 Soroban Resource Budget Report: fork-run\n\n\| f \| 100 \|/),
    }));
    const body: string = mockCreateComment.mock.calls[0][0].body;
    expect(body).not.toContain('budgetgate-report:evil');
    expect(body).not.toContain('Report: evil');
    expect(body).not.toContain('budgetgate-pr-history');
    expect(mockUpdateComment).not.toHaveBeenCalled();
  });

  it('posts one heading when the report file starts with the status line (#151)', async () => {
    workflowRunContext();
    mockOctokit([{ number: 77, state: 'open', head: { ref: 'feature-x', repo: { full_name: 'fork-owner/repo' } } }]);
    fs.writeFileSync('artifact.md', [
      '<!-- budgetgate-report:evil -->',
      '**✅ Budget Gate: Passed**: no function regressed.',
      '',
      '### 📊 Soroban Resource Budget Report: evil',
      '',
      '| f | 100 |',
    ].join('\n'));
    mockGetInput.mockImplementation(baseInputs({
      'post-comment': 'true',
      'report-path': 'artifact.md',
      'pr-number': '77',
      'comment-id': 'fork-run',
    }));

    await run();

    const body: string = mockCreateComment.mock.calls[0][0].body;
    expect(body.match(/### 📊 Soroban Resource Budget Report/g)).toHaveLength(1);
    expect(body).toMatch(/^<!-- budgetgate-report:fork-run -->\n### 📊 Soroban Resource Budget Report: fork-run\n\n\*\*✅ Budget Gate: Passed\*\*/);
    expect(body).not.toContain('Report: evil');
  });

  it('rejects a pr-number that does not match the pull request GitHub resolves', async () => {
    workflowRunContext();
    mockOctokit([{ number: 77, state: 'open', head: { ref: 'feature-x', repo: { full_name: 'fork-owner/repo' } } }]);
    writeArtifact();
    mockGetInput.mockImplementation(baseInputs({
      'post-comment': 'true',
      'report-path': 'artifact.md',
      'pr-number': '88',
    }));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith('report pr-number 88 does not match the workflow run\'s pull request 77');
    expect(mockCreateComment).not.toHaveBeenCalled();
    expect(mockUpdateComment).not.toHaveBeenCalled();
  });

  it('fails without trusting an artifact name when GitHub has no matching pull request', async () => {
    workflowRunContext();
    mockOctokit([], []);
    writeArtifact();
    mockGetInput.mockImplementation(baseInputs({
      'post-comment': 'true',
      'report-path': 'artifact.md',
      'pr-number': '77',
    }));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('Could not find an open pull request for workflow run 555'));
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it('falls back to pull requests associated with the workflow run commit', async () => {
    workflowRunContext();
    const { listAssociated } = mockOctokit([], [{ number: 77, state: 'open', head: { ref: 'feature-x', repo: { full_name: 'fork-owner/repo' } } }]);
    writeArtifact();
    mockGetInput.mockImplementation(baseInputs({
      'post-comment': 'true',
      'report-path': 'artifact.md',
    }));

    await run();

    expect(listAssociated).toHaveBeenCalledWith({ owner: 'test-owner', repo: 'test-repo', commit_sha: 'deadbeef' });
    expect(mockCreateComment).toHaveBeenCalledWith(expect.objectContaining({ issue_number: 77 }));
  });

  it('fails when report-path is empty for post-comment', async () => {
    workflowRunContext({ pull_requests: [{ number: 77 }] });
    mockOctokit([]);
    mockGetInput.mockImplementation(baseInputs({ 'post-comment': 'true' }));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith('post-comment needs report-path');
    expect(mockCreateComment).not.toHaveBeenCalled();
  });
});
