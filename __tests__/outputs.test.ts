import * as github from '@actions/github';
import * as fs from 'fs';
import { run } from '../src/run';
import { mockCreateComment, mockExec, mockGetInput, mockListComments, mockPaginate, mockSetFailed, mockSetOutput, mockUpdateComment, snapshotOf } from './helpers/mocks';

// The result output and the outputs that describe a run (#110).
describe('outputs', () => {
  const SNAPSHOT = '{"schema_version":"2.0","functions":[{"name":"a"},{"name":"b"},{"name":"c"}]}';
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'baseline-path': 'base.json', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  // core exits with exitCode; with a snapshot it writes one first, as a fixture run does.
  const core = (exitCode: number, snapshot: string | null = SNAPSHOT) => async (_cmd: string, args: string[]) => {
    if (snapshot !== null) fs.writeFileSync(snapshotOf(args), snapshot);
    return exitCode;
  };
  // report-path (#111) is a temporary file path, so these tests leave it out, as they do the
  // baseline-* (#113) and snapshot-* (#112) outputs, which baseline-source and snapshot-output test.
  const outputs = (): Record<string, string> => Object.fromEntries(mockSetOutput.mock.calls.filter((c) => c[0] !== 'report-path' && !/^(baseline|snapshot)-/.test(c[0])).map((c) => [c[0], c[1]]));

  beforeEach(() => {
    fs.writeFileSync('base.json', '{"schema_version":"2.0","functions":[]}');
    mockGetInput.mockImplementation(inputs());
  });

  it('is pass when core exits 0', async () => {
    mockExec.mockImplementation(core(0));

    await run();

    expect(outputs()).toEqual({ baseline_found: 'true', functions_measured: '3', regression_detected: 'false', result: 'pass', regression_accepted: 'false' });
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('is regression when core exits 1, and regression_detected is unchanged', async () => {
    mockExec.mockImplementation(core(1));

    await run();

    expect(outputs()).toEqual({ baseline_found: 'true', functions_measured: '3', regression_detected: 'true', result: 'regression', regression_accepted: 'false' });
    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringMatching(/regression/i));
  });

  it('is pass, with regression_accepted, when a maintainer accepted the regression', async () => {
    mockGetInput.mockImplementation(inputs({ 'override-label': 'budget-approved' }));
    (github.getOctokit as jest.Mock).mockReturnValue({
      paginate: mockPaginate,
      rest: {
        issues: {
          createComment: mockCreateComment, updateComment: mockUpdateComment, listComments: mockListComments,
          listEvents: jest.fn().mockResolvedValue({ data: [{ event: 'labeled', label: { name: 'budget-approved' }, actor: { login: 'maintainer' }, created_at: '2026-12-01T00:00:00Z' }] }),
        },
        pulls: { get: jest.fn().mockResolvedValue({ data: { labels: [{ name: 'budget-approved' }] } }) },
        repos: { getCollaboratorPermissionLevel: jest.fn().mockResolvedValue({ data: { permission: 'write' } }) },
      },
    });
    mockExec.mockImplementation(core(1));

    await run();

    expect(outputs()).toMatchObject({ regression_detected: 'false', result: 'pass', regression_accepted: 'true' });
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('is error when core cannot compare, and regression_detected stays false', async () => {
    mockExec.mockImplementation(core(2, null));

    await run();

    expect(outputs()).toEqual({ baseline_found: 'true', regression_detected: 'false', result: 'error' });
    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('exit code 2'));
  });

  it('is error for an invalid input, before core runs', async () => {
    mockGetInput.mockImplementation(inputs({ comment: 'sometimes' }));

    await run();

    // regression_detected is false on every run that fails before core reports (#69).
    expect(outputs()).toEqual({ regression_detected: 'false', result: 'error' });
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('is error when running core throws', async () => {
    mockExec.mockRejectedValue(new Error('Unable to locate executable file: ./budget-core'));

    await run();

    // regression_detected is false on every run that fails before core reports (#69).
    expect(outputs()).toEqual({ baseline_found: 'true', regression_detected: 'false', result: 'error' });
    expect(mockSetFailed).toHaveBeenCalledWith('Unable to locate executable file: ./budget-core');
  });

  it('says when no baseline was found', async () => {
    fs.rmSync('base.json');
    mockExec.mockImplementation(core(0));

    await run();

    expect(outputs()).toMatchObject({ baseline_found: 'false', result: 'pass' });
  });

  it('leaves functions_measured empty when the snapshot is not one', async () => {
    mockExec.mockImplementation(core(0, 'not json'));

    await run();

    expect(outputs()).not.toHaveProperty('functions_measured');
    expect(outputs()).toMatchObject({ result: 'pass' });
  });
});
