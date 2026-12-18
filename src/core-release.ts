import * as crypto from 'crypto';
import * as fs from 'fs';

// Core releases publish one binary per platform and a SHA256SUMS file covering them (core's
// release.yml). Releases up to v0.2.1 only include budget-core-linux-amd64.
const CORE_OS: Record<string, string> = { linux: 'linux', darwin: 'darwin', win32: 'windows' };
const CORE_ARCH: Record<string, string> = { x64: 'amd64', arm64: 'arm64' };
export const CORE_RELEASES = 'https://github.com/BudgetGate/soroban-budget-core/releases/download';

// coreAsset names the core release binary for a runner's os.platform() and os.arch().
export function coreAsset(platform: string, arch: string): string {
  const goos = CORE_OS[platform];
  const goarch = CORE_ARCH[arch];
  if (!goos || !goarch) {
    throw new Error(`binary-version has no core binary for ${platform}/${arch}: releases cover Linux, macOS and Windows on x64 and arm64. Build core and pass binary-path instead.`);
  }
  return `budget-core-${goos}-${goarch}${goos === 'windows' ? '.exe' : ''}`;
}

// verifyChecksum checks a downloaded file against its line in a SHA256SUMS file
// (`<sha256>  <name>` per line, as written by sha256sum).
export function verifyChecksum(filePath: string, sums: string, name: string): void {
  const line = sums.split('\n').map((l) => l.trim().split(/\s+/)).find((parts) => parts.length >= 2 && parts[1] === name);
  if (!line) {
    throw new Error(`SHA256SUMS has no entry for ${name}`);
  }
  const actual = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  const expected = line[0];
  if (!expected || actual !== expected.toLowerCase()) {
    throw new Error(`Checksum mismatch for ${name}: expected ${expected}, got ${actual}`);
  }
}
