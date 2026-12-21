import * as core from '@actions/core';
import * as github from '@actions/github';
import { dependabotRun } from '../src/permissions';
import { run } from '../src/run';
import { mockCreateComment, mockExec, mockGetInput, mockSetFailed, mockSummary } from './helpers/mocks';

// A pull request opened by Dependabot gets a read-only token and no Actions secrets (#201).
describe('Dependabot pull requests', () => {
  const inputs = (name: string) => ({ 'github-token': 'ghs_workflowtoken', 'fixture-path': 'fixture.json', 'binary-path': './budget-core' } as Record<string, string>)[name] ?? '';
  const forbidden = Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
  const warnings = () => (core.warning as jest.Mock).mock.calls.map(([m]) => String(m));
  const infos = () => (core.info as jest.Mock).mock.calls.map(([m]) => String(m));
  // A pull request from a branch of the same repository, opened by `author`, run by `actor`.
  const setPullRequest = (author: string, actor = author) =>
    Object.defineProperty(github, 'context', {
      value: { ...github.context, eventName: 'pull_request', actor, payload: { pull_request: { number: 7, user: { login: author }, base: { sha: 'basesha', repo: { full_name: 'o/r' } }, head: { repo: { full_name: 'o/r' } } } } },
      writable: true,
    });

  it.each([
    ['dependabot[bot]', 'dependabot[bot]', true],
    ['dependabot[bot]', 'a-maintainer', true], // a person re-ran it: GitHub keeps the privileges
    ['a-maintainer', 'dependabot[bot]', true],
    ['renovate[bot]', 'renovate[bot]', false], // GitHub gives other bots no special treatment
    ['a-maintainer', 'a-maintainer', false],
    ['github-actions[bot]', 'github-actions[bot]', false],
  ])('author %s, actor %s: %s', (author, actor, expected) => {
    setPullRequest(author, actor);
    expect(dependabotRun()).toBe(expected);
  });

  it('is false outside a pull request', () => {
    Object.defineProperty(github, 'context', { value: { ...github.context, eventName: 'push', actor: 'a-maintainer', payload: {} }, writable: true });
    expect(dependabotRun()).toBe(false);
  });

  it('explains a refused comment: the permission, the Dependabot secrets, and that the run still passes', async () => {
    setPullRequest('dependabot[bot]');
    mockGetInput.mockImplementation(inputs);
    mockExec.mockResolvedValue(0);
    mockCreateComment.mockRejectedValue(forbidden);

    await run();

    const message = warnings().find((w) => w.startsWith('Could not post the report as a PR comment'))!;
    expect(message).toContain('the workflow token has no `pull-requests: write` permission');
    expect(message).toContain('This run belongs to a Dependabot pull request.');
    expect(message).toContain('Dependabot secrets');
    expect(infos().some((i) => i.startsWith('This is a Dependabot pull request.'))).toBe(true);
    expect(mockSummary.addRaw).toHaveBeenCalled();
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('adds nothing for other pull requests, with the same refused comment', async () => {
    setPullRequest('a-maintainer');
    mockGetInput.mockImplementation(inputs);
    mockExec.mockResolvedValue(0);
    mockCreateComment.mockRejectedValue(forbidden);

    await run();

    expect(warnings().join('\n')).not.toContain('Dependabot');
    expect(infos().join('\n')).not.toContain('Dependabot');
  });

  it('posts the comment as usual when the workflow granted the permission', async () => {
    setPullRequest('dependabot[bot]');
    mockGetInput.mockImplementation(inputs);
    mockExec.mockResolvedValue(0);

    await run();

    expect(mockCreateComment).toHaveBeenCalled();
    expect(warnings().join('\n')).not.toContain('Dependabot');
  });
});
