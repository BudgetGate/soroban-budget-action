import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

// .github/scripts/check_commonjs.mjs, run on small project trees (#73).
describe('the CommonJS guard', () => {
  const SCRIPT = path.join(__dirname, '..', '.github', 'scripts', 'check_commonjs.mjs');
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  // project writes package.json with one dependency and that dependency's package.json.
  const project = (pkg: Record<string, unknown>, bundle = 'module.exports = {};\n') => {
    write('package.json', JSON.stringify({ dependencies: { '@actions/cache': '^5.3.0' } }));
    write('node_modules/@actions/cache/package.json', JSON.stringify({ name: '@actions/cache', version: '9.0.0', ...pkg }));
    write('dist/index.js', bundle);
  };
  const guard = () => {
    const result = spawnSync(process.execPath, [SCRIPT, process.cwd()], { encoding: 'utf8' });
    return { status: result.status, out: result.stdout + result.stderr };
  };

  it.each([
    ['a CommonJS main', { main: 'lib/cache.js' }],
    ['an exports map with require', { type: 'module', exports: { '.': { import: './lib/cache.js', require: './lib/cache.cjs' } } }],
    ['conditional exports with default .cjs', { type: 'module', exports: { import: './x.js', default: './x.cjs' } }],
    ['a string export in a CommonJS package', { exports: './lib/cache.js' }],
  ])('passes %s', (_label, pkg) => {
    project(pkg);
    expect(guard()).toEqual({ status: 0, out: expect.stringMatching(/^ok {3}1 runtime dependencies load from CommonJS/) });
  });

  it.each([
    ['an import-only exports map', { type: 'module', exports: { '.': { import: './lib/cache.js' } } }, '"exports" has no require or default entry, only import'],
    ['"type": "module" with a .js main', { type: 'module', main: 'lib/cache.js' }, '"main" resolves to lib/cache.js, an ES module ("type": "module")'],
    ['an .mjs default', { exports: { default: './lib/cache.mjs' } }, '"exports" resolves to ./lib/cache.mjs, an ES module'],
  ])('fails, naming the package, for %s', (_label, pkg, reason) => {
    project(pkg);
    const { status, out } = guard();
    expect(status).toBe(1);
    expect(out).toContain(`::error::@actions/cache@9.0.0: ${reason}`);
    expect(out).toContain('A5, A21');
  });

  it('fails on an ncc stub in a lazily loaded chunk', () => {
    project({ main: 'lib/cache.js' });
    write('dist/835.index.js', `var e = new Error("Cannot find module '@actions/cache'"); e.code = 'MODULE_NOT_FOUND'; throw e;\n`);
    const { status, out } = guard();
    expect(status).toBe(1);
    expect(out).toContain('::error::dist/835.index.js: has ncc\'s "Cannot find module" stub for @actions/cache');
  });

  it('fails on a dependency left to be required at run time', () => {
    project({ main: 'lib/cache.js' }, 'module.exports = eval("require")("@actions/cache");\n'.replace('module.exports = ', 'const lazy = () => '));
    const { status, out } = guard();
    expect(status).toBe(1);
    expect(out).toContain('::error::dist/index.js: requires @actions/cache at run time instead of bundling it');
  });

  it('fails when the bundle cannot be required', () => {
    project({ main: 'lib/cache.js' }, 'throw new Error("ERR_REQUIRE_ESM");\n');
    const { status, out } = guard();
    expect(status).toBe(1);
    expect(out).toMatch(/::error::dist\/index\.js: require\(\) failed \(exit code 1\): .*ERR_REQUIRE_ESM/);
  });

  it('loads the bundle without running what only runs as the main module', () => {
    project({ main: 'lib/cache.js' }, `if (require.main === module) { require('fs').writeFileSync(${JSON.stringify(path.join(process.cwd(), 'ran'))}, '1'); }\n`);
    expect(guard().status).toBe(0);
    expect(fs.existsSync('ran')).toBe(false);
  });

  it('fails when the dependencies are not installed', () => {
    project({ main: 'lib/cache.js' });
    fs.rmSync('node_modules', { recursive: true });
    expect(guard().out).toContain('@actions/cache: not installed at');
  });

  it('passes on this repository', () => {
    const result = spawnSync(process.execPath, [SCRIPT, path.join(__dirname, '..')], { encoding: 'utf8' });
    expect(result.stdout).toMatch(/^ok {3}5 runtime dependencies load from CommonJS/);
    expect(result.status).toBe(0);
  });
});
