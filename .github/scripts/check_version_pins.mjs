// Checks that the README and every example pin one Action version and one core version (#79).
// Users copy these files, and a release edits each pin by hand. This only checks that the pins
// agree with each other; whether they are the latest releases is a separate check.
//
// Usage: node .github/scripts/check_version_pins.mjs [repository root]
// Exit 0 when every pin agrees, 1 when one differs or none is found.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ACTION_PIN = /BudgetGate\/soroban-budget-action@(v[0-9][^\s'"#]*)/;
// binary-version: 0.2.8, '0.2.8' or "0.2.8". An expression (${{ inputs.binary-version }}) is not a pin.
const CORE_PIN = /^\s*binary-version:\s*['"]?([0-9][^\s'"#]*)['"]?\s*(#.*)?$/;

function exampleFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...exampleFiles(full));
    else if (/\.ya?ml$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

// findPins returns every Action and core pin in the files, with the file and line it is on.
export function findPins(root) {
  const files = [path.join(root, 'README.md'), ...exampleFiles(path.join(root, 'examples'))];
  const pins = { action: [], core: [] };
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const where = `${path.relative(root, file).split(path.sep).join('/')}:${i + 1}`;
      const action = line.match(ACTION_PIN);
      if (action) pins.action.push({ where, version: action[1] });
      const corePin = line.match(CORE_PIN);
      if (corePin) pins.core.push({ where, version: corePin[1] });
    });
  }
  return pins;
}

// checkPins returns one message per pin that differs from the version most pins use.
export function checkPins(pins) {
  const problems = [];
  for (const [kind, list] of [['Action', pins.action], ['core binary-version', pins.core]]) {
    if (list.length === 0) {
      problems.push(`No ${kind} pin found in README.md or examples/.`);
      continue;
    }
    const counts = new Map();
    for (const p of list) counts.set(p.version, (counts.get(p.version) ?? 0) + 1);
    // The version most files use is taken as the intended one, so the message names the odd ones out.
    const expected = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    for (const p of list) {
      if (p.version !== expected) {
        problems.push(`${p.where}: ${kind} pin ${p.version} differs from ${expected}, used in ${counts.get(expected)} other places.`);
      }
    }
  }
  return problems;
}

// Run only when called as a script, so the functions above can be imported.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] ?? '.');
  const pins = findPins(root);
  const problems = checkPins(pins);
  if (problems.length) {
    for (const p of problems) console.log(`::error::${p}`);
    process.exit(1);
  }
  console.log(`ok   Action ${pins.action[0].version} in ${pins.action.length} places, core ${pins.core[0].version} in ${pins.core.length} places`);
}
