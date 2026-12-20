import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as tc from '@actions/tool-cache';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CORE_RELEASES, coreAsset, verifyChecksum } from './core-release';

const TOOL_NAME = 'soroban-budget-core';

// downloadCore downloads the runner's binary from a core release, checks it against the release's
// SHA256SUMS, caches it and returns its path.
export async function downloadCore(
  binaryVersion: string,
  options: { verifyAttestation?: boolean; githubToken?: string } = {},
): Promise<string> {
  let version = binaryVersion;
  if (version === 'latest') {
    const https = await import('https');
    const token = core.getInput('github-token') || process.env.GITHUB_TOKEN || '';
    const headers: Record<string, string> = { 'User-Agent': 'soroban-budget-action', 'Accept': 'application/vnd.github+json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const tag = await new Promise<string>((resolve, reject) => {
      https.get('https://api.github.com/repos/BudgetGate/soroban-budget-core/releases/latest', { headers }, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
            reject(new Error(`GitHub API request for the latest core release failed with HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
            return;
          }
          try {
            const parsed = JSON.parse(body) as { tag_name?: string };
            if (parsed.tag_name) resolve(parsed.tag_name.replace(/^v/, ''));
            else reject(new Error('No tag_name in latest release response.'));
          } catch (e) { reject(e); }
        });
      }).on('error', reject);
    });
    version = tag;
    core.info(`Resolved latest core release: v${version}`);
  }
  const asset = coreAsset(os.platform(), os.arch());
  const release = `${CORE_RELEASES}/v${version}`;
  // SHA256SUMS lists every binary in the release, so an older release without this platform's
  // binary fails here with a clear message instead of a 404.
  const sums = fs.readFileSync(await tc.downloadTool(`${release}/SHA256SUMS`), 'utf8');
  if (!sums.split('\n').some((line) => line.trim().split(/\s+/)[1] === asset)) {
    throw new Error(`soroban-budget-core v${version} has no ${asset}: releases up to v0.2.1 only include budget-core-linux-amd64. Use a newer binary-version, a Linux x64 runner, or binary-path.`);
  }
  const binaryName = asset.endsWith('.exe') ? 'budget-core.exe' : 'budget-core';

  // Reuse a cached copy when it is still intact.
  const cachedDir = tc.find(TOOL_NAME, version, os.arch());
  if (cachedDir) {
    const cachedPath = path.join(cachedDir, binaryName);
    try {
      verifyChecksum(cachedPath, sums, asset);
      core.info(`Using cached soroban-budget-core v${version}.`);
      if (options.verifyAttestation) {
        await verifyAttestation(cachedPath, options.githubToken);
      }
      if (os.platform() !== 'win32') {
        await exec.exec('chmod', ['+x', cachedPath]);
      }
      // A damaged cache entry that no longer starts is replaced like one that fails verification.
      await smokeRun(cachedPath, asset);
      return cachedPath;
    } catch (e) {
      core.warning(`Cached soroban-budget-core failed verification and is being replaced: ${e}`);
    }
  }

  core.info(`Downloading soroban-budget-core v${version} (${asset})...`);
  const downloadPath = await tc.downloadTool(`${release}/${asset}`);
  verifyChecksum(downloadPath, sums, asset);
  core.info(`Checksum of ${asset} matches the release's SHA256SUMS.`);

  const storedPath = await tc.cacheFile(downloadPath, binaryName, TOOL_NAME, version);
  const binaryPath = path.join(storedPath, binaryName);

  if (os.platform() !== 'win32') {
    await exec.exec('chmod', ['+x', binaryPath]);
  }

  if (options.verifyAttestation) {
    await verifyAttestation(binaryPath, options.githubToken);
  }

  // Provenance is checked before the binary is executed at all, then it is smoke-run (#67).
  await smokeRun(binaryPath, asset);
  core.info(`Downloaded soroban-budget-core v${version}.`);
  return binaryPath;
}

export async function verifyAttestation(binaryPath: string, token?: string): Promise<void> {
  const repo = 'BudgetGate/soroban-budget-core';
  const env = { ...process.env };
  if (token) {
    env.GH_TOKEN = token;
    env.GITHUB_TOKEN = token;
  }
  try {
    const exitCode = await exec.exec('gh', ['attestation', 'verify', binaryPath, '--repo', repo], { env: env as { [key: string]: string } });
    if (exitCode !== 0) {
      throw new Error(`gh attestation verify exited with code ${exitCode}`);
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    if (/ENOENT|not found|command not found/i.test(detail)) {
      throw new Error('verify-attestation needs the GitHub CLI (gh) on the runner; it is present on GitHub-hosted runners. Install gh or set verify-attestation to false.');
    }
    throw new Error(`Build provenance verification failed for ${binaryPath}: ${detail}`);
  }
  core.info(`Build provenance verified for ${binaryPath}.`);
}

// smokeRun runs the downloaded binary once with --help (#67). A binary the runner cannot execute
// (too old a kernel, a missing system feature, a damaged tool-cache entry) then fails the step
// here, naming the asset, instead of later as "core failed" with a failed-run comment for a
// measurement that never ran. Its output is discarded: it is not part of the report.
async function smokeRun(binaryPath: string, asset: string): Promise<void> {
  const runner = `${os.platform()}/${os.arch()}`;
  const advice = 'Build core and pass binary-path instead.';
  let exitCode: number;
  try {
    exitCode = await exec.exec(binaryPath, ['--help'], {
      ignoreReturnCode: true,
      silent: true,
      listeners: { stdout: () => undefined, stderr: () => undefined },
    });
  } catch (e) {
    throw new Error(`The downloaded ${asset} could not be started on this ${runner} runner: ${e instanceof Error ? e.message : String(e)}. ${advice}`);
  }
  if (exitCode !== 0) {
    throw new Error(`The downloaded ${asset} exited with code ${exitCode} when run with --help on this ${runner} runner, so it cannot measure here. ${advice}`);
  }
  core.info(`${asset} runs on this runner.`);
}
