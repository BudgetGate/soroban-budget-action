import * as github from '@actions/github';
import * as fs from 'fs';
import { hasPushTrigger } from '../src/first-run';
import { run } from '../src/run';
import { mockCreateComment, mockExec, mockGetInput, mockListComments, mockPaginate, mockSetFailed, mockUpdateComment } from './helpers/mocks';

describe('hasPushTrigger', () => {
  it.each([
    ['on: push', true],
    ['on: [push, pull_request]', true],
    ['on:\n  pull_request:\n  push:\n    branches: [main]\n', true],
    ['on:\n  pull_request:\n', false],
    ['on: pull_request', false],
    ['on:\n  pull_request:\n  # push:\n', false],
    ['on:\n  pull_request:\n    branches: [push-fix]\n', false],
  ])('%j -> %s', (workflow, expected) => {
    expect(hasPushTrigger(workflow)).toBe(expected);
  });
});

// The note of a pull request that found no baseline (#200).
describe('first-run report', () => {
  const WORKFLOW = '.github/workflows/gate.yml';
  const comment = () => mockCreateComment.mock.calls[0]?.[0].body as string;
  const workflow = (text: string) => {
    fs.mkdirSync('.github/workflows', { recursive: true });
    fs.writeFileSync(WORKFLOW, text);
    process.env.GITHUB_WORKFLOW_REF = `o/r/${WORKFLOW}@refs/pull/1/merge`;
    process.env.GITHUB_WORKSPACE = process.cwd();
  };
  const octokit = (listWorkflowRuns?: jest.Mock) => (github.getOctokit as jest.Mock).mockReturnValue({
    paginate: mockPaginate,
    rest: { issues: { createComment: mockCreateComment, updateComment: mockUpdateComment, listComments: mockListComments }, ...(listWorkflowRuns ? { actions: { listWorkflowRuns } } : {}) },
  });

  beforeEach(() => {
    mockGetInput.mockImplementation((name: string) => ({ 'github-token': 'fake-token', 'baseline-path': 'baseline.json', 'fixture-path': 'fixture.json', 'binary-path': './budget-core' } as Record<string, string>)[name] ?? '');
    mockExec.mockResolvedValue(0);
  });
  afterEach(() => {
    delete process.env.GITHUB_WORKFLOW_REF;
    delete process.env.GITHUB_WORKSPACE;
  });

  it('welcomes a first run, says it is expected and passes, and says what creates the baseline', async () => {
    workflow('on:\n  pull_request:\n  push:\n    branches: [main]\n');
    octokit(jest.fn().mockResolvedValue({ data: { total_count: 0 } }));

    await run();

    expect(comment()).toContain('**Welcome to Budget Gate.**');
    expect(comment()).toContain('That is expected, and the check passes.');
    expect(comment()).toContain('runs on a push to `main`');
    expect(comment()).not.toContain('does not run on pushes');
    expect(comment()).not.toContain('If this is not your first run');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('gives the lines to add when the workflow has no push trigger', async () => {
    workflow('on:\n  pull_request:\n');
    octokit(jest.fn().mockResolvedValue({ data: { total_count: 0 } }));

    await run();

    expect(comment()).toContain('**This workflow does not run on pushes to `main`**');
    expect(comment()).toContain('> push:\n>   branches: [main]');
  });

  it('is about a lost cache when the default branch already ran this workflow successfully', async () => {
    workflow('on:\n  pull_request:\n  push:\n');
    const list = jest.fn().mockResolvedValue({ data: { total_count: 2 } });
    octokit(list);

    await run();

    expect(list).toHaveBeenCalledWith(expect.objectContaining({ workflow_id: 'gate.yml', branch: 'main', event: 'push', status: 'success' }));
    expect(comment()).toContain('**The baseline was lost.**');
    expect(comment()).not.toContain('Welcome to Budget Gate');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it.each([
    ['the token cannot list runs', () => octokit(jest.fn().mockRejectedValue(new Error('Resource not accessible by integration')))],
    ['the API has no such call', () => octokit()],
  ])('still welcomes, and hedges about an expired cache, when %s', async (_name, setup) => {
    workflow('on:\n  pull_request:\n  push:\n');
    setup();

    await run();

    expect(comment()).toContain('**Welcome to Budget Gate.**');
    expect(comment()).toContain('If this is not your first run, GitHub may have removed the cached baseline');
  });

  it('says nothing about the trigger when the workflow file cannot be read', async () => {
    process.env.GITHUB_WORKFLOW_REF = 'o/r/.github/workflows/missing.yml@refs/pull/1/merge';
    octokit(jest.fn().mockResolvedValue({ data: { total_count: 0 } }));

    await run();

    expect(comment()).toContain('**Welcome to Budget Gate.**');
    expect(comment()).not.toContain('does not run on pushes');
  });
});
