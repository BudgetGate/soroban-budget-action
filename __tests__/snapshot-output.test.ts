import * as fs from 'fs';
import * as path from 'path';
import { run } from '../src/run';
import { snapshotFacts, SNAPSHOT_OUTPUTS } from '../src/snapshot-output';
import { fixtureSnapshot, mockExec, mockGetInput, mockSetFailed, mockSetOutput, mockUpdateComment, mockCreateComment, snapshotOf } from './helpers/mocks';

// The snapshot outputs (#112).
describe('snapshot outputs', () => {
  const placeholderInputs = (overrides: Record<string, string>) => (name: string) =>
    ({ 'github-token': 'fake-token', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  const SNAPSHOT = { schema_version: '2.0', network: 'testnet', generated_at: '2026-10-27T14:07:42Z', commit_sha: 'headsha', functions: [{ name: 'bump' }, { name: 'relay' }] };
  const outputs = () => Object.fromEntries(mockSetOutput.mock.calls.filter(([name]) => (SNAPSHOT_OUTPUTS as readonly string[]).includes(name)));
  // A fake core writes the snapshot where it is told to: .budgetgate/snapshot-<scope>.json for a
  // fixture run (#65).
  const writes = (exitCode: number) => mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
    const file = snapshotOf(args);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(SNAPSHOT));
    return exitCode;
  });

  it.each([0, 1])('sets them from the measured snapshot in fixture mode (core exits %i)', async (exitCode) => {
    mockGetInput.mockImplementation(placeholderInputs({ 'fixture-path': 'fixture.json' }));
    writes(exitCode);

    await run();

    expect(outputs()).toEqual({
      'snapshot-path': path.resolve(fixtureSnapshot()),
      'snapshot-commit': 'headsha',
      'snapshot-network': 'testnet',
      'snapshot-schema-version': '2.0',
    });
  });

  it('sets them from new-path, also when the path has spaces', async () => {
    mockGetInput.mockImplementation(placeholderInputs({ 'fixture-path': '', 'new-path': 'my snapshots/pr snapshot.json' }));
    fs.mkdirSync('my snapshots');
    fs.writeFileSync('my snapshots/pr snapshot.json', JSON.stringify(SNAPSHOT));
    mockExec.mockResolvedValue(0);

    await run();

    expect(outputs()['snapshot-path']).toBe(path.resolve('my snapshots', 'pr snapshot.json'));
    expect(path.isAbsolute(outputs()['snapshot-path'])).toBe(true);
    expect(mockSetOutput).toHaveBeenCalledWith('functions_measured', '2');
  });

  it('resolves the path against working-directory', async () => {
    fs.mkdirSync('contracts');
    const dir = path.resolve('contracts');
    mockGetInput.mockImplementation(placeholderInputs({ 'fixture-path': 'fixture.json', 'working-directory': 'contracts' }));
    fs.writeFileSync('contracts/fixture.json', '[]');
    writes(0);

    await run();

    expect(fs.realpathSync(outputs()['snapshot-path'])).toBe(fs.realpathSync(path.join(dir, fixtureSnapshot())));
  });

  it('sets every one to empty when core failed', async () => {
    mockGetInput.mockImplementation(placeholderInputs({ 'fixture-path': 'fixture.json' }));
    writes(2);

    await run();

    expect(outputs()).toEqual({ 'snapshot-path': '', 'snapshot-commit': '', 'snapshot-network': '', 'snapshot-schema-version': '' });
  });

  it('sets them before the report, so a failure there still leaves them set', async () => {
    mockGetInput.mockImplementation(placeholderInputs({ 'fixture-path': 'fixture.json' }));
    writes(0);
    mockCreateComment.mockRejectedValue(new Error('comment API down'));
    mockUpdateComment.mockRejectedValue(new Error('comment API down'));

    await run();

    expect(outputs()['snapshot-path']).toBe(path.resolve(fixtureSnapshot()));
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('gives only the path for a file that is not a snapshot, and leaves missing fields empty', () => {
    fs.writeFileSync('broken.json', '{"schema_version":');
    expect(snapshotFacts('broken.json')).toEqual({ 'snapshot-path': path.resolve('broken.json'), 'snapshot-commit': '', 'snapshot-network': '', 'snapshot-schema-version': '' });
    fs.writeFileSync('old.json', '{"schema_version":"1.0","functions":[]}');
    expect(snapshotFacts('old.json')).toMatchObject({ 'snapshot-commit': '', 'snapshot-network': '', 'snapshot-schema-version': '1.0' });
  });
});
