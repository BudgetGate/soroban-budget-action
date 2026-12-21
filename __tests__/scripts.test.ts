import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const repoRoot = path.resolve(__dirname, '..');

function runNodeScript(scriptRelPath: string, args: string[] = []) {
  return spawnSync(process.execPath, [path.join(repoRoot, scriptRelPath), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

describe('check_licenses.mjs', () => {
  it('passes on the committed dist/licenses.txt', () => {
    const res = runNodeScript('.github/scripts/check_licenses.mjs');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('apache-arrow: Apache-2.0');
  });

  it('fails when a package has a disallowed license', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lic-'));
    const file = path.join(tmp, 'licenses.txt');
    fs.writeFileSync(file, 'evil-pkg\nGPL-3.0\n\nGNU GENERAL PUBLIC LICENSE');
    const res = runNodeScript('.github/scripts/check_licenses.mjs', [file]);
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('GPL-3.0');
  });

  it('fails when a package has a missing or unclear license', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lic-'));
    const file = path.join(tmp, 'licenses.txt');
    fs.writeFileSync(file, 'mystery-pkg\nUNKNOWN\n\nSome text');
    const res = runNodeScript('.github/scripts/check_licenses.mjs', [file]);
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('missing or unclear license');
  });
});

describe('check_changelog.mjs', () => {
  it('passes for the current package.json version with --dry-run', () => {
    const res = runNodeScript('.github/scripts/check_changelog.mjs', ['--dry-run']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('## [v');
  });

  it('fails for a version that does not exist', () => {
    const res = runNodeScript('.github/scripts/check_changelog.mjs', ['v0.9.9']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('CHANGELOG.md has no section for v0.9.9.');
  });
});

describe('docs_tables.mjs (#210)', () => {
  // Runs the script in a temporary repository root with its own action.yml and README.md.
  function runInTmp(action: string, readme: string, args: string[]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-tables-'));
    fs.writeFileSync(path.join(tmp, 'action.yml'), action);
    fs.writeFileSync(path.join(tmp, 'README.md'), readme);
    const res = spawnSync(process.execPath, [path.join(repoRoot, '.github', 'scripts', 'docs_tables.mjs'), ...args], { cwd: tmp, encoding: 'utf8' });
    const updated = fs.readFileSync(path.join(tmp, 'README.md'), 'utf8');
    fs.rmSync(tmp, { recursive: true, force: true });
    return { res, updated };
  }
  const actionYml = `name: Test\ninputs:\n  foo:\n    description: 'Does foo'\n    required: false\n    default: 'bar'\n  baz:\n    description: 'No default'\n    required: true\noutputs:\n  out:\n    description: 'The result'\nruns:\n  using: 'node24'\n  main: 'dist/index.js'\n`;
  const markers = '<!-- inputs-table:start -->\nold\n<!-- inputs-table:end -->\n\n<!-- outputs-table:start -->\nold\n<!-- outputs-table:end -->\n';

  it('fails when a table differs, names the command that fixes it, and --write fixes it', () => {
    const check = runInTmp(actionYml, markers, ['--check', 'README.md']);
    expect(check.res.status).toBe(1);
    expect(check.res.stdout).toContain('node .github/scripts/docs_tables.mjs --write README.md');
    expect(check.res.stdout).toContain('| `baz` | Yes | — | No default |');

    const write = runInTmp(actionYml, markers, ['--write', 'README.md']);
    expect(write.res.status).toBe(0);
    expect(write.updated).toContain('| `foo` | No | `bar` | Does foo |');
    expect(write.updated).toContain('| `out` | The result |');
    const again = runInTmp(actionYml, write.updated, ['--check', 'README.md']);
    expect(again.res.status).toBe(0);
  });

  it('leaves text outside the markers alone and can print the tables with --stdout', () => {
    const readme = `Before\n\n${markers}\nAfter\n`;
    const write = runInTmp(actionYml, readme, ['--write', 'README.md']);
    expect(write.updated.startsWith('Before\n\n')).toBe(true);
    expect(write.updated.endsWith('\nAfter\n')).toBe(true);
    const stdout = runInTmp(actionYml, markers, ['--stdout']);
    expect(stdout.res.status).toBe(0);
    expect(stdout.res.stdout).toContain('| Input | Required | Default | Description |');
    expect(stdout.res.stdout).toContain('| Output | Description |');
  });

  it('passes on the committed README', () => {
    const res = runNodeScript('.github/scripts/docs_tables.mjs', ['--check', 'README.md']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('inputs and outputs tables match action.yml');
  });
});
