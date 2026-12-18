import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as tc from '@actions/tool-cache';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CORE_RELEASES, coreAsset, verifyChecksum } from './core-release';

// downloadCore downloads the runner's binary from a core release, checks it against the release's
// SHA256SUMS, caches it and returns its path.
export async function downloadCore(binaryVersion: string): Promise<string> {
  const asset = coreAsset(os.platform(), os.arch());
  core.info(`Downloading soroban-budget-core v${binaryVersion} (${asset})...`);
  const release = `${CORE_RELEASES}/v${binaryVersion}`;
  // SHA256SUMS lists every binary in the release, so an older release without this platform's
  // binary fails here with a clear message instead of a 404.
  const sums = fs.readFileSync(await tc.downloadTool(`${release}/SHA256SUMS`), 'utf8');
  if (!sums.split('\n').some((line) => line.trim().split(/\s+/)[1] === asset)) {
    throw new Error(`soroban-budget-core v${binaryVersion} has no ${asset}: releases up to v0.2.1 only include budget-core-linux-amd64. Use a newer binary-version, a Linux x64 runner, or binary-path.`);
  }
  const downloadPath = await tc.downloadTool(`${release}/${asset}`);
  verifyChecksum(downloadPath, sums, asset);
  core.info(`Checksum of ${asset} matches the release's SHA256SUMS.`);

  const binaryName = asset.endsWith('.exe') ? 'budget-core.exe' : 'budget-core';
  const cachedPath = await tc.cacheFile(downloadPath, binaryName, 'soroban-budget-core', binaryVersion);
  const binaryPath = path.join(cachedPath, binaryName);

  if (os.platform() !== 'win32') {
    await exec.exec('chmod', ['+x', binaryPath]);
  }
  return binaryPath;
}
