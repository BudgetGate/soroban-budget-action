// Checks that the CommonJS bundle in dist/ can load every runtime dependency (#73).
//
//   node .github/scripts/check_commonjs.mjs [root]
//
// This repo builds dist/ with ncc as CommonJS. An ESM-only dependency cannot be required from it,
// and ncc then bundles a "Cannot find module" stub in its place, with green CI: that happened
// with @actions/cache 6.x (A5) and the @actions/* majors (A21; see CONTRIBUTING.md, "ESM-only
// dependencies"). Three checks, each naming the package and the reason when it fails:
//
//   1. metadata: each runtime dependency in package.json, as installed in node_modules, has an
//      entry CommonJS can load. Node 24 can require() many ES modules, so a require() that works
//      here does not prove that ncc bundled the package.
//   2. load: dist/index.js loads with require() in a separate Node process. src/index.ts only
//      calls run() when it is the main module, so this does not run the Action.
//   3. stubs: no file in dist/ (lazily loaded chunks included) has ncc's "Cannot find module"
//      stub, or a require left for node_modules at run time, for one of those packages.
//
// Needs no npm packages. Exits 1 when a check fails.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '.');
const problems = [];
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const dependencies = Object.keys(readJson(join(root, 'package.json')).dependencies ?? {});

// cjsEntry returns the file a require() of the package resolves to through `exports`, or undefined
// when the conditions only offer import.
function cjsEntry(target) {
  if (typeof target === 'string') return target;
  if (Array.isArray(target)) return target.map(cjsEntry).find(Boolean);
  if (target && typeof target === 'object') {
    for (const condition of ['require', 'node', 'default']) {
      if (condition in target) {
        const entry = cjsEntry(target[condition]);
        if (entry) return entry;
      }
    }
  }
  return undefined;
}

// isEsmFile says whether Node loads the file as an ES module.
const isEsmFile = (file, type) => file.endsWith('.mjs') || (!file.endsWith('.cjs') && type === 'module');

for (const name of dependencies) {
  const manifest = join(root, 'node_modules', name, 'package.json');
  if (!existsSync(manifest)) {
    problems.push(`${name}: not installed at ${manifest}. Run npm ci first.`);
    continue;
  }
  const pkg = readJson(manifest);
  const exportsField = pkg.exports;
  let entry;
  let from;
  if (exportsField === undefined) {
    entry = pkg.main ?? 'index.js';
    from = pkg.main ? '"main"' : 'the default index.js';
  } else {
    // "exports" is either the "." target itself or a map of subpaths.
    const isSubpathMap = typeof exportsField === 'object' && !Array.isArray(exportsField) && Object.keys(exportsField).some((k) => k.startsWith('.'));
    entry = cjsEntry(isSubpathMap ? exportsField['.'] : exportsField);
    from = '"exports"';
  }
  const why = `so ncc would bundle a "Cannot find module" stub instead of it (see CONTRIBUTING.md, "ESM-only dependencies"; A5, A21). Keep the last CommonJS major, or bundle with ESM.`;
  if (entry === undefined) {
    problems.push(`${name}@${pkg.version}: ${from} has no require or default entry, only import, ${why}`);
  } else if (isEsmFile(entry, pkg.type)) {
    problems.push(`${name}@${pkg.version}: ${from} resolves to ${entry}, an ES module${pkg.type === 'module' ? ' ("type": "module")' : ''}, ${why}`);
  }
}

const dist = join(root, 'dist');
const bundle = join(dist, 'index.js');
const loaded = spawnSync(process.execPath, ['-e', 'require(process.argv[1])', bundle], { encoding: 'utf8', timeout: 60_000 });
if (loaded.status !== 0) {
  // Node prints the file and source line first; on Windows those take more lines, so the
  // message names the error line itself (the one with the error code) when there is one.
  const lines = (loaded.stderr || loaded.error?.message || '').trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const errorLine = lines.find((line) => /ERR_[A-Z_]+|^\w*Error\b/.test(line));
  problems.push(`dist/index.js: require() failed (exit code ${loaded.status}): ${errorLine ?? lines.slice(0, 3).join(' ')}`);
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
for (const file of readdirSync(dist).filter((f) => f.endsWith('.js'))) {
  const text = readFileSync(join(dist, file), 'utf8');
  for (const name of dependencies) {
    const stub = new RegExp(`Cannot find module ['"]${escape(name)}(['"/])`);
    const external = new RegExp(`eval\\(["']require["']\\)\\(["']${escape(name)}(["'/])`);
    if (stub.test(text)) problems.push(`dist/${file}: has ncc's "Cannot find module" stub for ${name}: the package could not be required when bundling, so the Action fails when it loads it.`);
    if (external.test(text)) problems.push(`dist/${file}: requires ${name} at run time instead of bundling it; the Action has no node_modules, so this fails.`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.log(`::error::${problem}`);
  process.exitCode = 1;
} else {
  console.log(`ok   ${dependencies.length} runtime dependencies load from CommonJS (${dependencies.join(', ')}); dist/index.js loads; no stubs in ${readdirSync(dist).filter((f) => f.endsWith('.js')).length} dist/ files`);
}
