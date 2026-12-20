// Checks the Action against the real core release named in the README: that core accepts every
// flag the Action can pass, and that its exit codes mean what the Action takes them to mean.
//
//   node .github/scripts/core_contract.mjs
//
// Needs Node 24 (it imports the Action's TypeScript) and no npm packages. Exits 1 on a mismatch
// and 3 when the release could not be downloaded, which says nothing about the Action.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { coreArgs, THRESHOLD_INPUTS } from '../../src/core-args.ts';
import { CORE_RELEASES, coreAsset, verifyChecksum } from '../../src/core-release.ts';

const ATTEMPTS = 3;

class NetworkError extends Error {}

async function download(url) {
  for (let attempt = 1; ; attempt++) {
    let problem;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      problem = `HTTP ${response.status}`;
    } catch (e) {
      problem = e.cause?.message ?? e.message;
    }
    // GitHub answered that the file does not exist: the README names a release core does not have.
    if (problem === 'HTTP 404') throw new Error(`${url} does not exist`);
    if (attempt === ATTEMPTS) throw new NetworkError(`${url}: ${problem} (${ATTEMPTS} attempts)`);
    await sleep(attempt * 5_000);
  }
}

function thresholdFlags() {
  return THRESHOLD_INPUTS.map((name) => `--${name}`).join(' ');
}

async function main() {
  const version = /^\s*binary-version:\s*['"]?([\d.]+)/m.exec(readFileSync(new URL('../../README.md', import.meta.url), 'utf8'))?.[1];
  if (!version) throw new Error('README.md has no binary-version');

  const dir = mkdtempSync(join(tmpdir(), 'core-contract-'));
  const asset = coreAsset(platform(), arch());
  const binary = join(dir, asset);
  const release = `${CORE_RELEASES}/v${version}`;
  const sums = (await download(`${release}/SHA256SUMS`)).toString('utf8');
  writeFileSync(binary, await download(`${release}/${asset}`));
  verifyChecksum(binary, sums, asset);
  chmodSync(binary, 0o755);
  console.log(`Checksum of ${asset} v${version} matches.`);

  const failures = [];
  const check = (name, ok, result) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
    if (!ok) failures.push(`${name}: exit code ${result.status}, ${(result.stderr || result.error?.message || result.stdout || 'no output').trim().split('\n')[0]}`);
  };
  const core = (args) => spawnSync(binary, args, { encoding: 'utf8', timeout: 60_000 });

  const baselinePath = join(dir, 'baseline.json');
  // Every threshold input set, so core is shown to accept each flag and the value after it.
  const thresholds = THRESHOLD_INPUTS.map((name) => [name, '20']);
  const fixtureRun = { baselinePath, snapshotPath: 'new.json', fixturePath: 'fixture.json', rpcUrl: 'https://rpc.invalid', commitSha: 'abc', execute: true, thresholds, failOnCapWarning: true };
  // The exit-code checks below compare with core's default thresholds.
  const compare = (snapshotPath, baseline = baselinePath) => coreArgs({ ...fixtureRun, baselinePath: baseline, snapshotPath, fixturePath: '', thresholds: [], failOnCapWarning: false });

  // Core parses its whole command line before --version, which then prints and exits 0 without
  // reading a file or the network. An unknown flag, or one that no longer takes a value, does not
  // get that far.
  const accepts = (args) => {
    const result = core([...args, '--version']);
    return { result, ok: result.status === 0 && result.stdout.startsWith('budget-core ') };
  };
  const commands = [coreArgs(fixtureRun), compare('new.json'), coreArgs({ ...fixtureRun, fixturePath: '' })];
  for (const args of commands) {
    const { result, ok } = accepts(args);
    check(`core accepts ${args.filter((a) => a.startsWith('--')).join(' ')}`, ok, result);
  }
  const unknown = accepts(['--not-a-core-flag', 'x']);
  check('core rejects an unknown flag, so the checks above can fail', !unknown.ok, unknown.result);

  // A flag added to coreArgs must also be passed by the commands above.
  // Threshold flags are built from THRESHOLD_INPUTS, so they are not literals in coreArgs.
  const passable = [...(coreArgs.toString() + thresholdFlags()).matchAll(/--[a-z][a-z-]*/g)].map((m) => m[0]);
  const untested = [...new Set(passable)].filter((flag) => !commands.flat().includes(flag));
  if (untested.length > 0) failures.push(`coreArgs can pass ${untested.join(', ')}, which this script does not check`);

  const snapshot = (name, cpu) => {
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify({
      schema_version: '2.0',
      functions: [{ name: 'f', fixture_id: 'f', cpu_instructions: cpu, memory_bytes: null, read_bytes: 100, write_bytes: 100, read_entries: 1, write_entries: 1, pct_of_network_cap: 0 }],
    }));
    return file;
  };
  snapshot('baseline.json', 1_000_000);
  const exits = [
    ['nothing changed', 0, compare(snapshot('same.json', 1_000_000))],
    ['a cost doubled', 1, compare(snapshot('doubled.json', 2_000_000))],
    // The value of a threshold input reaches core: +100% is within --max-delta-pct 150.
    ['a cost doubled within max-delta-pct 150', 0, coreArgs({ ...fixtureRun, baselinePath, snapshotPath: join(dir, 'doubled.json'), fixturePath: '', thresholds: [['max-delta-pct', '150']], failOnCapWarning: false })],
    ['the baseline is missing', 2, compare(join(dir, 'same.json'), join(dir, 'missing.json'))],
  ];
  for (const [name, want, args] of exits) {
    // Comparing two snapshots reads the network's limits from an RPC server unless cap warnings
    // are off. The Action never passes this flag; here it keeps the result independent of testnet.
    const result = core([...args, '--cap-warning-pct', '0']);
    check(`core exits ${want} when ${name}`, result.status === want, result);
  }

  if (failures.length > 0) throw new Error(failures.join('; '));
}

try {
  await main();
} catch (e) {
  const network = e instanceof NetworkError;
  console.log(`::error title=${network ? 'Network problem, core was not checked' : 'The Action and core do not match'}::${e.message}`);
  process.exitCode = network ? 3 : 1;
}
