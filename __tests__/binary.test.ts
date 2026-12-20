import * as core from '@actions/core';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import * as https from 'https';
import { EventEmitter } from 'events';

jest.mock('https');
import { coreAsset, verifyChecksum } from '../src/core-release';
import { run } from '../src/run';
import { mockGetInput, mockSetFailed, mockExec, mockDownloadTool, mockCacheFile, mockFind, fixtureSnapshot } from './helpers/mocks';

describe('soroban-budget-action', () => {
  describe('binary-version', () => {
    const RELEASE = 'https://github.com/BudgetGate/soroban-budget-core/releases/download/v1.2.3';
    const CORE_ASSET = 'budget-core-linux-amd64';
    const sha256 = (data: string) => crypto.createHash('sha256').update(data).digest('hex');

    beforeEach(() => {
      fs.writeFileSync('base.json', '{"schema_version":"2.0","functions":[]}');
      mockGetInput.mockImplementation((name: string) => {
        switch (name) {
          case 'github-token': return 'fake-token';
          case 'baseline-path': return 'base.json';
          case 'fixture-path': return 'fixture.json';
          case 'rpc-url': return 'https://rpc.example';
          case 'binary-version': return '1.2.3';
          default: return '';
        }
      });
      (os.platform as jest.Mock).mockReturnValue('linux');
      (os.arch as jest.Mock).mockReturnValue('x64');
      fs.writeFileSync('downloaded-binary', 'binary bytes');
      mockCacheFile.mockResolvedValue('/tmp/cached');
      mockExec.mockResolvedValue(0);
    });

    // downloadTool returns the binary first, then the checksum file with the given contents.
    const serveRelease = (sums: string) => {
      fs.writeFileSync('downloaded-sums', sums);
      mockDownloadTool.mockImplementation(async (url: string) =>
        url.endsWith('/SHA256SUMS') ? 'downloaded-sums' : 'downloaded-binary');
    };

    it('downloads the release binary, checks it against SHA256SUMS and runs it', async () => {
      mockFind.mockReturnValue('');
      serveRelease(`${sha256('binary bytes')}  ${CORE_ASSET}\n`);

      await run();

      expect(mockFind).toHaveBeenCalledWith('soroban-budget-core', '1.2.3', 'x64');
      expect(mockDownloadTool).toHaveBeenCalledWith(`${RELEASE}/budget-core-linux-amd64`);
      expect(mockDownloadTool).toHaveBeenCalledWith(`${RELEASE}/SHA256SUMS`);
      expect(mockCacheFile).toHaveBeenCalledWith('downloaded-binary', 'budget-core', 'soroban-budget-core', '1.2.3');
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Downloaded soroban-budget-core v1.2.3.'));
      // The binary path is built with path.join, so it uses the runner's separator.
      const cachedBinary = path.join('/tmp/cached', 'budget-core');
      expect(mockExec).toHaveBeenCalledWith('chmod', ['+x', cachedBinary]);
      expect(mockExec).toHaveBeenCalledWith(
        cachedBinary,
        ['--baseline', 'base.json', '--fixture', 'fixture.json', '--rpc-url', 'https://rpc.example', '--output-json', fixtureSnapshot(), '--commit-sha', 'headsha'],
        expect.any(Object)
      );
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it('reuses a verified cached binary without downloading it', async () => {
      const cacheDir = path.join(process.cwd(), 'cached-core');
      fs.mkdirSync(cacheDir);
      fs.writeFileSync(path.join(cacheDir, 'budget-core'), 'binary bytes');
      mockFind.mockReturnValue(cacheDir);
      serveRelease(`${sha256('binary bytes')}  ${CORE_ASSET}\n`);

      await run();

      expect(mockFind).toHaveBeenCalledWith('soroban-budget-core', '1.2.3', 'x64');
      expect(mockDownloadTool).toHaveBeenCalledTimes(1);
      expect(mockDownloadTool).toHaveBeenCalledWith(`${RELEASE}/SHA256SUMS`);
      expect(mockCacheFile).not.toHaveBeenCalled();
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Using cached soroban-budget-core v1.2.3.'));
      expect(core.info).not.toHaveBeenCalledWith(expect.stringContaining('Downloading soroban-budget-core'));
      expect(mockExec).toHaveBeenCalledWith(path.join(cacheDir, 'budget-core'), expect.any(Array), expect.any(Object));
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it('replaces a corrupt cached binary with a warning and downloads it again', async () => {
      const cacheDir = path.join(process.cwd(), 'corrupt-cache');
      fs.mkdirSync(cacheDir);
      fs.writeFileSync(path.join(cacheDir, 'budget-core'), 'corrupted bytes');
      mockFind.mockReturnValue(cacheDir);
      serveRelease(`${sha256('binary bytes')}  ${CORE_ASSET}\n`);

      await run();

      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Cached soroban-budget-core failed verification'));
      expect(mockDownloadTool).toHaveBeenCalledWith(`${RELEASE}/${CORE_ASSET}`);
      expect(mockCacheFile).toHaveBeenCalledWith('downloaded-binary', 'budget-core', 'soroban-budget-core', '1.2.3');
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Downloaded soroban-budget-core v1.2.3.'));
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it('verifies build provenance with gh through the environment, not the command line or log', async () => {
      mockGetInput.mockImplementation((name: string) => {
        switch (name) {
          case 'github-token': return 'fake-token';
          case 'baseline-path': return 'base.json';
          case 'fixture-path': return 'fixture.json';
          case 'binary-version': return '1.2.3';
          case 'verify-attestation': return 'true';
          default: return '';
        }
      });
      mockFind.mockReturnValue('');
      serveRelease(`${sha256('binary bytes')}  ${CORE_ASSET}\n`);
      mockExec.mockResolvedValue(0);

      await run();

      const cachedBinary = path.join('/tmp/cached', 'budget-core');
      const ghCall = mockExec.mock.calls.find((call) => call[0] === 'gh');
      expect(ghCall).toBeDefined();
      expect(ghCall![1]).toEqual(['attestation', 'verify', cachedBinary, '--repo', 'BudgetGate/soroban-budget-core']);
      expect(ghCall![1]).not.toContain('fake-token');
      expect(ghCall![2].env).toEqual(expect.objectContaining({ GH_TOKEN: 'fake-token', GITHUB_TOKEN: 'fake-token' }));
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Build provenance verified'));
      expect(core.info).not.toHaveBeenCalledWith(expect.stringContaining('fake-token'));
      expect(core.setFailed).not.toHaveBeenCalled();
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it('stops before running the binary when provenance verification fails', async () => {
      mockGetInput.mockImplementation((name: string) => {
        switch (name) {
          case 'github-token': return 'fake-token';
          case 'baseline-path': return 'base.json';
          case 'fixture-path': return 'fixture.json';
          case 'binary-version': return '1.2.3';
          case 'verify-attestation': return 'true';
          default: return '';
        }
      });
      mockFind.mockReturnValue('');
      serveRelease(`${sha256('binary bytes')}  ${CORE_ASSET}\n`);
      mockExec.mockImplementation(async (cmd: string) => (cmd === 'gh' ? 1 : 0));

      await run();

      const cachedBinary = path.join('/tmp/cached', 'budget-core');
      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('Build provenance verification failed'));
      expect(mockExec).not.toHaveBeenCalledWith(cachedBinary, expect.anything(), expect.anything());
    });

    it('fails clearly when gh is missing for attestation verification', async () => {
      mockGetInput.mockImplementation((name: string) => {
        switch (name) {
          case 'github-token': return 'fake-token';
          case 'baseline-path': return 'base.json';
          case 'fixture-path': return 'fixture.json';
          case 'binary-version': return '1.2.3';
          case 'verify-attestation': return 'true';
          default: return '';
        }
      });
      mockFind.mockReturnValue('');
      serveRelease(`${sha256('binary bytes')}  ${CORE_ASSET}\n`);
      mockExec.mockImplementation(async (cmd: string) => {
        if (cmd === 'gh') throw new Error('spawn gh ENOENT');
        return 0;
      });

      await run();

      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('needs the GitHub CLI (gh)'));
      expect(mockExec).not.toHaveBeenCalledWith(path.join('/tmp/cached', 'budget-core'), expect.anything(), expect.anything());
    });

    it('resolves latest before cache lookup and attestation verification', async () => {
      mockGetInput.mockImplementation((name: string) => {
        switch (name) {
          case 'github-token': return 'fake-token';
          case 'baseline-path': return 'base.json';
          case 'fixture-path': return 'fixture.json';
          case 'binary-version': return 'latest';
          case 'verify-attestation': return 'true';
          default: return '';
        }
      });
      const cacheDir = path.join(process.cwd(), 'latest-cache');
      fs.mkdirSync(cacheDir);
      fs.writeFileSync(path.join(cacheDir, 'budget-core'), 'binary bytes');
      mockFind.mockReturnValue(cacheDir);
      serveRelease(`${sha256('binary bytes')}  ${CORE_ASSET}\n`);
      mockExec.mockResolvedValue(0);
      const get = https.get as jest.Mock;
      get.mockImplementation((_url: any, _options: any, callback: any) => {
        const request = new EventEmitter();
        const response = new EventEmitter() as any;
        response.statusCode = 200;
        callback(response);
        process.nextTick(() => {
          response.emit('data', Buffer.from(JSON.stringify({ tag_name: 'v1.2.3' })));
          response.emit('end');
        });
        return request;
      });

      await run();

      expect(get).toHaveBeenCalledWith('https://api.github.com/repos/BudgetGate/soroban-budget-core/releases/latest', expect.anything(), expect.any(Function));
      expect(mockFind).toHaveBeenCalledWith('soroban-budget-core', '1.2.3', 'x64');
      expect(mockDownloadTool).toHaveBeenCalledWith(`${RELEASE}/SHA256SUMS`);
      expect(mockDownloadTool).not.toHaveBeenCalledWith(`${RELEASE}/${CORE_ASSET}`);
      const cachedBinary = path.join(cacheDir, 'budget-core');
      expect(mockExec).toHaveBeenCalledWith('gh', ['attestation', 'verify', cachedBinary, '--repo', 'BudgetGate/soroban-budget-core'], expect.anything());
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it('masks the RPC URL in the log, since it can carry an API key', async () => {
      serveRelease(`${sha256('binary bytes')}  ${CORE_ASSET}\n`);

      await run();

      expect(core.setSecret).toHaveBeenCalledWith('https://rpc.example');
    });

    it.each([
      { name: 'the checksum differs', sums: `${'0'.repeat(64)}  ${CORE_ASSET}\n`, error: `Checksum mismatch for ${CORE_ASSET}` },
      { name: 'SHA256SUMS has no entry for the binary', sums: `${sha256('binary bytes')}  other-file\n`, error: `soroban-budget-core v1.2.3 has no ${CORE_ASSET}` },
    ])('fails without caching or running the binary when $name', async ({ sums, error }) => {
      serveRelease(sums);

      await run();

      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining(error));
      expect(mockCacheFile).not.toHaveBeenCalled();
      expect(mockExec).not.toHaveBeenCalled();
    });

    it.each([
      { platform: 'linux', arch: 'arm64', asset: 'budget-core-linux-arm64', binary: 'budget-core' },
      { platform: 'darwin', arch: 'x64', asset: 'budget-core-darwin-amd64', binary: 'budget-core' },
      { platform: 'darwin', arch: 'arm64', asset: 'budget-core-darwin-arm64', binary: 'budget-core' },
      { platform: 'win32', arch: 'x64', asset: 'budget-core-windows-amd64.exe', binary: 'budget-core.exe' },
      { platform: 'win32', arch: 'arm64', asset: 'budget-core-windows-arm64.exe', binary: 'budget-core.exe' },
    ])('downloads $asset on $platform/$arch', async ({ platform, arch, asset, binary }) => {
      (os.platform as jest.Mock).mockReturnValue(platform);
      (os.arch as jest.Mock).mockReturnValue(arch);
      serveRelease(`${sha256('other bytes')}  ${CORE_ASSET}\n${sha256('binary bytes')}  ${asset}\n`);

      await run();

      expect(mockDownloadTool).toHaveBeenCalledWith(`${RELEASE}/${asset}`);
      expect(mockCacheFile).toHaveBeenCalledWith('downloaded-binary', binary, 'soroban-budget-core', '1.2.3');
      const cachedBinary = path.join('/tmp/cached', binary);
      // Windows has no chmod and needs none.
      if (platform === 'win32') {
        expect(mockExec).not.toHaveBeenCalledWith('chmod', expect.anything());
      } else {
        expect(mockExec).toHaveBeenCalledWith('chmod', ['+x', cachedBinary]);
      }
      expect(mockExec).toHaveBeenCalledWith(cachedBinary, expect.any(Array), expect.any(Object));
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it('fails clearly on a release without the runner\'s binary', async () => {
      (os.platform as jest.Mock).mockReturnValue('darwin');
      (os.arch as jest.Mock).mockReturnValue('arm64');
      // Releases up to v0.2.1 list only the Linux x64 binary.
      serveRelease(`${sha256('binary bytes')}  ${CORE_ASSET}\n`);

      await run();

      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('soroban-budget-core v1.2.3 has no budget-core-darwin-arm64'));
      expect(mockDownloadTool).not.toHaveBeenCalledWith(`${RELEASE}/budget-core-darwin-arm64`);
      expect(mockCacheFile).not.toHaveBeenCalled();
      expect(mockExec).not.toHaveBeenCalled();
    });

    it.each([
      { platform: 'win32', arch: 'ia32' },
      { platform: 'freebsd', arch: 'x64' },
    ])('refuses to download on $platform/$arch', async ({ platform, arch }) => {
      (os.platform as jest.Mock).mockReturnValue(platform);
      (os.arch as jest.Mock).mockReturnValue(arch);

      await run();

      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining(`binary-version has no core binary for ${platform}/${arch}`));
      expect(mockDownloadTool).not.toHaveBeenCalled();
    });
  });

  describe('coreAsset', () => {
    it.each([
      ['linux', 'x64', 'budget-core-linux-amd64'],
      ['linux', 'arm64', 'budget-core-linux-arm64'],
      ['darwin', 'x64', 'budget-core-darwin-amd64'],
      ['darwin', 'arm64', 'budget-core-darwin-arm64'],
      ['win32', 'x64', 'budget-core-windows-amd64.exe'],
      ['win32', 'arm64', 'budget-core-windows-arm64.exe'],
    ])('names the binary for %s/%s', (platform, arch, asset) => {
      expect(coreAsset(platform, arch)).toBe(asset);
    });
  });

  describe('verifyChecksum', () => {
    it('accepts an uppercase checksum and ignores other entries', () => {
      fs.writeFileSync('f', 'abc');
      const sum = crypto.createHash('sha256').update('abc').digest('hex').toUpperCase();
      expect(() => verifyChecksum('f', `deadbeef  other\n${sum}  f\n`, 'f')).not.toThrow();
    });
  });
});
