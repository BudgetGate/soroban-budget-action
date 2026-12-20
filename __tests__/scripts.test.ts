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
