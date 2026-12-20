import * as core from '@actions/core';
import * as fs from 'fs';
import * as github from '@actions/github';
import * as path from 'path';
import { forkPullRequest, permissionMessage, permissionsBlock, PERMISSIONS } from '../src/permissions';
import { run } from '../src/run';
import { mockCreateComment, mockExec, mockGetInput, mockSetFailed, mockSummary, snapshotOf } from './helpers/mocks';

// A missing permission is explained, never fails the step, and a fork is known in advance (#123).
describe('token permissions', () => {
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'ghs_workflowtoken', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  const forbidden = Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
  const warnings = () => (core.warning as jest.Mock).mock.calls.map(([m]) => String(m));
  const setPullRequest = (head: unknown, base: unknown, eventName = 'pull_request') =>
    Object.defineProperty(github, 'context', { value: { ...github.context, eventName, payload: { pull_request: { number: 123, base: { sha: 'basesha', repo: base }, head: { repo: head } } } }, writable: true });

  it('gives the exact lines for a pull request from the same repository', async () => {
    mockGetInput.mockImplementation(inputs({ 'check-name': 'Budget' }));
    mockExec.mockResolvedValue(0);
    mockCreateComment.mockRejectedValue(forbidden);

    await run();

    const message = warnings().find((w) => w.startsWith('Could not post the report as a PR comment'))!;
    expect(message).toContain('the workflow token has no `pull-requests: write` permission');
    expect(message).toContain('permissions:\n  checks: write\n  contents: read\n  pull-requests: write');
    expect(message).toContain('Settings → Actions → General → Workflow permissions');
    expect(message).not.toContain('fork');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('skips the writes for a fork and says the report is in the summary', async () => {
    setPullRequest({ full_name: 'someone/fork' }, { full_name: 'owner/repo' });
    mockGetInput.mockImplementation(inputs({ 'regression-label': 'budget', 'check-name': 'Budget' }));
    mockExec.mockResolvedValue(1);

    await run();

    expect(mockCreateComment).not.toHaveBeenCalled();
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('This pull request comes from someone/fork'));
    expect(mockSummary.addRaw).toHaveBeenCalled();
    expect(warnings().filter((w) => w.startsWith('Could not'))).toEqual([]);
  });

  it('treats pull_request_target and same-repository pull requests as not a fork', () => {
    setPullRequest({ full_name: 'someone/fork' }, { full_name: 'owner/repo' }, 'pull_request_target');
    expect(forkPullRequest()).toBeUndefined();
    setPullRequest({ full_name: 'owner/repo' }, { full_name: 'owner/repo' });
    expect(forkPullRequest()).toBeUndefined();
    setPullRequest(null, { full_name: 'owner/repo' });
    expect(forkPullRequest()).toBe('a deleted fork');
  });

  it('keeps the own message for other errors', () => {
    const message = permissionMessage(Object.assign(new Error('Server Error'), { status: 500 }), 'post the report as a PR comment', 'comment', 'ghs_x', ['comment']);
    expect(message).toBe('Could not post the report as a PR comment: Error: Server Error');
  });

  it('has its own message for a personal token with too few rights', () => {
    const message = permissionMessage(forbidden, 'add the snapshot to history.json on budget-history', 'history', 'github_pat_abc', ['history']);
    expect(message).toContain('the token given through github-token is not allowed to');
    expect(message).toContain('"Contents: Read and write"');
    expect(message).not.toContain('github_pat_abc');
  });

  it('gives the history-branch hint when the branch cannot be written', async () => {
    Object.defineProperty(github, 'context', { value: { ...github.context, eventName: 'push', ref: 'refs/heads/main', sha: 'abcdef1234567', payload: { repository: { default_branch: 'main' } } }, writable: true });
    // No history branch yet, and the token cannot create one.
    const getBranch = jest.fn().mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    const createTree = jest.fn().mockRejectedValue(forbidden);
    const base = (github.getOctokit as jest.Mock)();
    (github.getOctokit as jest.Mock).mockReturnValue({ ...base, rest: { ...base.rest, git: { createTree }, repos: { getBranch } } });
    mockGetInput.mockImplementation(inputs({ 'history-branch': 'budget-history' }));
    // Core writes the snapshot it is given; it needs a function to be saved at all (#199).
    mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
      fs.writeFileSync(snapshotOf(args), JSON.stringify({ schema_version: '1.0', functions: [{ name: 'f' }] }));
      return 0;
    });

    await run();

    // The write's warning, not the baseline lookup's (which also reads the history branch).
    const message = warnings().find((w) => w.includes('add the snapshot to history.json on budget-history'));
    expect(message).toContain('`contents: write`');
    expect(message).toContain('permissions:\n  contents: write\n  pull-requests: write');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('gives write over read for the same scope', () => {
    expect(permissionsBlock(['baseline', 'history'])).toBe('permissions:\n  contents: write');
  });

  it('keeps the README table in step with the features', () => {
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    const table = readme.split('<!-- permissions-table -->')[1]!.split('<!-- /permissions-table -->')[0]!;
    const rows = table.trim().split('\n').slice(2).map((row) => row.split('|').map((c) => c.trim()).filter(Boolean));
    expect(rows).toEqual(Object.values(PERMISSIONS).map((p) => [p.feature, `\`${p.permission}\``]));
  });
});
