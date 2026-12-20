import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

describe('examples/build-fixture.sh', () => {
  it('runs SETUP_CALLS before measuring, with the configured network and RPC URL', () => {
    const script = path.resolve(__dirname, '..', 'examples', 'build-fixture.sh');
    const bin = path.join(process.cwd(), 'stub-bin');
    fs.mkdirSync(bin);
    const log = path.join(process.cwd(), 'stellar.log');
    const id = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB';
    fs.writeFileSync(path.join(bin, 'stellar'), `#!/usr/bin/env bash
echo "$*" >> "$STELLAR_LOG"
case "$1 $2" in
  "keys add") cat >/dev/null ;;
  "keys address") echo "GADDRESSSECRETKEYRUN" ;;
  "keys generate") echo "ok" ;;
  "ledger entry") echo '{"entries":[{' ;;
  "contract id") echo "${id}" ;;
  "contract deploy") echo "ok" ;;
  "contract build") echo "" ;;
  "contract invoke")
    if [[ " $* " == *" --build-only "* ]]; then echo "AAAA"; else echo "ok"; fi ;;
  "tx new") echo "ok" ;;
esac
`, { mode: 0o755 });
    const config = path.join(process.cwd(), 'config.sh');
    fs.writeFileSync(config, `CONTRACTS=("my_contract target/wasm32v1-none/release/my.wasm")
CALLS=("inc my_contract increment" "set my_contract set --memo 'a b'")
SETUP_CALLS=("my_contract seed --amount 5")
ACCOUNTS=("alice")
OUT=budget/fixture.json
`);
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      STELLAR_LOG: log,
      CONFIG_FILE: config,
      BUDGET_GATE_SECRET_KEY: 'test-secret',
      NETWORK: 'custom',
      RPC_URL: 'http://localhost:8000/soroban/rpc',
      GITHUB_ENV: '',
    };

    // The stub's `contract build` writes nothing, and the script checks that each wasm exists.
    const wasm = path.join(process.cwd(), 'target', 'wasm32v1-none', 'release', 'my.wasm');
    fs.mkdirSync(path.dirname(wasm), { recursive: true });
    fs.writeFileSync(wasm, '');

    execFileSync('bash', [script], { cwd: process.cwd(), env, stdio: 'pipe' });

    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    const setupIndex = calls.findIndex((line) => line.includes('invoke') && line.includes('seed --amount 5'));
    const measureIndex = calls.findIndex((line) => line.includes('invoke') && line.includes('--build-only'));
    expect(setupIndex).toBeGreaterThan(-1);
    expect(measureIndex).toBeGreaterThan(setupIndex);
    expect(calls[setupIndex]).toContain('--network custom --rpc-url http://localhost:8000/soroban/rpc -- seed --amount 5');
    const fixture = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'budget', 'fixture.json'), 'utf8'));
    expect(fixture).toHaveLength(2);
    expect(fixture[0]).toEqual({ name: 'inc', fixture_id: 'inc', xdr: 'AAAA' });
    expect(fixture[1].name).toBe('set');
  });

  it('supports OPTIMIZE=true, CARGO_PROFILE, and CARGO_FEATURES and deploys .optimized.wasm', () => {
    const script = path.resolve(__dirname, '..', 'examples', 'build-fixture.sh');
    const bin = path.join(process.cwd(), 'stub-bin-opt');
    fs.mkdirSync(bin, { recursive: true });
    const log = path.join(process.cwd(), 'stellar-opt.log');
    const id = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB';
    fs.writeFileSync(path.join(bin, 'stellar'), `#!/usr/bin/env bash
echo "$*" >> "$STELLAR_LOG"
case "$1 $2" in
  "keys add") cat >/dev/null ;;
  "keys address") echo "GADDRESSSECRETKEYRUN" ;;
  "keys generate") echo "ok" ;;
  "ledger entry") echo '{"entries":[{' ;;
  "contract id") echo "${id}" ;;
  "contract deploy") echo "ok" ;;
  "contract build") echo "" ;;
  "contract invoke")
    if [[ " $* " == *" --build-only "* ]]; then echo "AAAA"; else echo "ok"; fi ;;
  "tx new") echo "ok" ;;
esac
`, { mode: 0o755 });
    const config = path.join(process.cwd(), 'config-opt.sh');
    fs.writeFileSync(config, `CONTRACTS=("my_contract target/wasm32v1-none/release/my_opt.wasm")
CALLS=("inc my_contract increment")
OUT=budget/fixture-opt.json
`);
    const plainWasm = path.join(process.cwd(), 'target', 'wasm32v1-none', 'release', 'my_opt.wasm');
    const optWasm = path.join(process.cwd(), 'target', 'wasm32v1-none', 'release', 'my_opt.optimized.wasm');
    fs.mkdirSync(path.dirname(plainWasm), { recursive: true });
    fs.writeFileSync(plainWasm, 'plain');
    fs.writeFileSync(optWasm, 'opt');

    execFileSync('bash', [script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        STELLAR_LOG: log,
        CONFIG_FILE: config,
        BUDGET_GATE_SECRET_KEY: 'test-secret',
        OPTIMIZE: 'true',
        CARGO_PROFILE: 'release-with-logs',
        CARGO_FEATURES: 'feat1',
        GITHUB_ENV: '',
      },
      stdio: 'pipe',
    });

    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    const buildCall = calls.find((line) => line.startsWith('contract build'));
    expect(buildCall).toContain('--optimize');
    expect(buildCall).toContain('--profile release-with-logs');
    expect(buildCall).toContain('--features feat1');
    const deployCall = calls.find((line) => line.startsWith('contract deploy'));
    expect(deployCall).toContain('my_opt.optimized.wasm');
  });
});
