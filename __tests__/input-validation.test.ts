import * as core from '@actions/core';
import * as fs from 'fs';
import { run } from '../src/run';
import { mockCreateComment, mockDownloadTool, mockExec, mockGetInput, mockRestoreCache, mockSetFailed } from './helpers/mocks';

// Common input mistakes are caught before anything is downloaded, restored or run (#68).
describe('input validation', () => {
  const RPC = 'https://rpc.example/v1/secret-api-key';
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  // Nothing past validation happened: no download, cache, core run or comment.
  const expectNothingRan = () => {
    expect(mockDownloadTool).not.toHaveBeenCalled();
    expect(mockRestoreCache).not.toHaveBeenCalled();
    expect(mockExec).not.toHaveBeenCalled();
    expect(mockCreateComment).not.toHaveBeenCalled();
  };
  const logged = (): string => JSON.stringify([(core.info as jest.Mock).mock.calls, (core.warning as jest.Mock).mock.calls, mockSetFailed.mock.calls]);

  beforeEach(() => {
    mockExec.mockResolvedValue(0);
  });

  it.each([
    ['v0.2.3', 'binary-version must be a core release version such as 0.2.8, or latest, not "v0.2.3". Leave out the leading v: 0.2.3.'],
    ['0.2', 'binary-version must be a core release version such as 0.2.8, or latest, not "0.2".'],
    ['0.2.8 ', 'binary-version must be a core release version such as 0.2.8, or latest, not "0.2.8 ".'],
    ['../../evil', 'binary-version must be a core release version such as 0.2.8, or latest, not "../../evil".'],
  ])('fails before any download for binary-version %j', async (version, message) => {
    mockGetInput.mockImplementation(inputs({ 'binary-path': '', 'binary-version': version }));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith(message);
    expectNothingRan();
  });

  it.each(['0.2.8', '1.0.0-rc.1', 'latest'])('accepts binary-version %s', async (version) => {
    mockGetInput.mockImplementation(inputs({ 'binary-path': '', 'binary-version': version }));
    mockDownloadTool.mockRejectedValue(new Error('stop after validation'));

    await run();

    // It got past validation to the download (or, for latest, the release lookup).
    expect(mockSetFailed).not.toHaveBeenCalledWith(expect.stringContaining('binary-version must be'));
  });

  it('says that binary-path wins over binary-version, and does not validate the unused version', async () => {
    mockGetInput.mockImplementation(inputs({ 'binary-version': 'v9' }));

    await run();

    expect(core.info).toHaveBeenCalledWith('binary-path is set, so it is used and binary-version v9 is not downloaded.');
    expect(mockDownloadTool).not.toHaveBeenCalled();
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('warns, without the URL, that rpc-url is ignored without fixture-path', async () => {
    mockGetInput.mockImplementation(inputs({ 'fixture-path': '', 'rpc-url': RPC }));

    await run();

    expect(core.warning).toHaveBeenCalledWith('rpc-url is set but fixture-path is not, so it is ignored: core only calls the RPC to measure a fixture.');
    expect(logged()).not.toContain('secret-api-key');
    expect(mockExec).toHaveBeenCalled();
  });

  it('warns about a baseline-path that is a directory and uses the cache instead', async () => {
    fs.mkdirSync('baseline.json');
    mockGetInput.mockImplementation(inputs({ 'baseline-path': 'baseline.json' }));

    await run();

    expect(core.warning).toHaveBeenCalledWith('baseline-path baseline.json is not a file, so it is not used as the baseline; the cached baseline is used instead.');
    expect(mockRestoreCache).toHaveBeenCalled();
    expect(mockExec.mock.calls[0][1].slice(0, 2)).toEqual(['--baseline', '.budgetgate/baseline.json']);
  });

  it('fails, naming the inputs, when there is no fixture-path, no new-path and no new.json', async () => {
    fs.rmSync('new.json');
    mockGetInput.mockImplementation(inputs({ 'fixture-path': '' }));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith('Neither fixture-path nor new-path is set, and new.json does not exist. Set fixture-path, or leave new-path unset and provide new.json.');
    expectNothingRan();
  });

  it('fails when new-path does not exist', async () => {
    mockGetInput.mockImplementation(inputs({ 'fixture-path': '', 'new-path': 'budget/new.json' }));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith('new-path budget/new.json does not exist. Write the snapshot in an earlier step, or set fixture-path to measure one.');
    expectNothingRan();
  });

  it('fails with the path when fixture-path does not exist, before posting anything', async () => {
    mockGetInput.mockImplementation(inputs({ 'fixture-path': 'budget/fixture.json' }));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringMatching(/^fixture-path budget\/fixture\.json is not a file \(it does not exist\)\. Write the fixture in an earlier step, or fix the path \(relative to .+\)\.$/));
    expectNothingRan();
  });

  it('fails when fixture-path is a directory', async () => {
    fs.mkdirSync('budget');
    mockGetInput.mockImplementation(inputs({ 'fixture-path': 'budget' }));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('fixture-path budget is not a file. '));
    expectNothingRan();
  });

  it('leaves empty inputs as they were: the defaults still run core', async () => {
    mockGetInput.mockImplementation(inputs({ 'fixture-path': '', 'binary-path': '' }));

    await run();

    expect(mockExec).toHaveBeenCalledWith('./budget-core', ['--baseline', '.budgetgate/baseline.json', '--new', 'new.json'], expect.any(Object));
    expect(mockSetFailed).not.toHaveBeenCalled();
  });
});
