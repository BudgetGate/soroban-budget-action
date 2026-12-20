import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { run } from '../src/run';
import { mockCacheFile, mockCreateComment, mockDownloadTool, mockExec, mockGetInput, mockRestoreCache, mockSetFailed, mockSetOutput } from './helpers/mocks';

// The downloaded core binary is run once with --help before it measures anything (#67).
describe('smoke-running the downloaded core binary', () => {
  const ASSET = 'budget-core-darwin-arm64';
  const cachedBinary = path.join('/tmp/cached', 'budget-core');
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'fixture-path': 'fixture.json', 'binary-version': '1.2.3', ...overrides } as Record<string, string>)[name] ?? '';
  const order: string[] = [];
  // exec stands in for chmod, the smoke run and core; helpCode is what --help returns.
  const execWith = (help: number | Error) => async (cmd: string, args: string[], options?: { listeners?: { stdout?: (b: Buffer) => void } }) => {
    order.push(`${cmd === cachedBinary ? 'core' : cmd} ${args[0]}`);
    if (args[0] === '--help') {
      options?.listeners?.stdout?.(Buffer.from('Usage of budget-core:\n  -baseline string'));
      if (help instanceof Error) throw help;
      return help;
    }
    options?.listeners?.stdout?.(Buffer.from('| f | report |'));
    return 0;
  };

  beforeEach(() => {
    order.length = 0;
    mockGetInput.mockImplementation(inputs());
    (os.platform as jest.Mock).mockReturnValue('darwin');
    (os.arch as jest.Mock).mockReturnValue('arm64');
    fs.writeFileSync('downloaded-binary', 'binary bytes');
    fs.writeFileSync('downloaded-sums', `${crypto.createHash('sha256').update('binary bytes').digest('hex')}  ${ASSET}\n`);
    mockDownloadTool.mockImplementation(async (url: string) => (url.endsWith('/SHA256SUMS') ? 'downloaded-sums' : 'downloaded-binary'));
    mockCacheFile.mockResolvedValue('/tmp/cached');
    mockRestoreCache.mockImplementation(async () => {
      order.push('restoreCache');
      return undefined;
    });
  });

  it('runs --help after chmod and before the baseline and the measurement, without adding to the report', async () => {
    mockExec.mockImplementation(execWith(0));

    await run();

    expect(order).toEqual([`chmod +x`, 'core --help', 'restoreCache', 'core --baseline']);
    const help = mockExec.mock.calls.find((c) => c[1][0] === '--help');
    expect(help?.[2]).toMatchObject({ ignoreReturnCode: true, silent: true });
    const body: string = mockCreateComment.mock.calls[0][0].body;
    expect(body).toContain('| f | report |');
    expect(body).not.toContain('Usage of budget-core');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('fails early, naming the asset, when --help exits 2', async () => {
    mockExec.mockImplementation(execWith(2));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith(`The downloaded ${ASSET} exited with code 2 when run with --help on this darwin/arm64 runner, so it cannot measure here. Build core and pass binary-path instead.`);
    expect(order).toEqual(['chmod +x', 'core --help']);
    expect(mockRestoreCache).not.toHaveBeenCalled();
    expect(mockCreateComment).not.toHaveBeenCalled();
    // Every failed run sets regression_detected to false (#69); nothing else is reported.
    expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'false');
    expect(mockSetOutput).not.toHaveBeenCalledWith('regression_detected', 'true');
  });

  it('fails early with the reason when the binary cannot be started', async () => {
    mockExec.mockImplementation(execWith(Object.assign(new Error(`Unable to locate executable file: ${cachedBinary}`), { code: 'ENOENT' })));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith(`The downloaded ${ASSET} could not be started on this darwin/arm64 runner: Unable to locate executable file: ${cachedBinary}. Build core and pass binary-path instead.`);
    expect(mockRestoreCache).not.toHaveBeenCalled();
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it('runs the Windows binary without chmod', async () => {
    (os.platform as jest.Mock).mockReturnValue('win32');
    (os.arch as jest.Mock).mockReturnValue('x64');
    fs.writeFileSync('downloaded-sums', `${crypto.createHash('sha256').update('binary bytes').digest('hex')}  budget-core-windows-amd64.exe\n`);
    mockExec.mockImplementation(execWith(0));

    await run();

    expect(mockExec).toHaveBeenCalledWith(path.join('/tmp/cached', 'budget-core.exe'), ['--help'], expect.any(Object));
    expect(order).not.toContain('chmod +x');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('does not smoke-run a binary given with binary-path', async () => {
    mockGetInput.mockImplementation(inputs({ 'binary-path': './budget-core' }));
    mockExec.mockImplementation(execWith(2));

    await run();

    expect(mockExec).not.toHaveBeenCalledWith(expect.anything(), ['--help'], expect.anything());
    expect(mockDownloadTool).not.toHaveBeenCalled();
    expect(mockSetFailed).not.toHaveBeenCalled();
  });
});
