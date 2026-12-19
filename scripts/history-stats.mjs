// Prints what a history.json is made of, to find the cause of a large file (#193).
//
//   node scripts/history-stats.mjs history.json
//   git show budgetgate-history:history.json | node scripts/history-stats.mjs -
//
// Shows the file's size, how many snapshots it holds, the size it has written compactly (as the
// Action writes it) and indented (as versions up to v0.2.4 did), the snapshots' function counts,
// and the functions that take the most room across all snapshots. Reads the file only.
import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/history-stats.mjs <history.json | ->');
  process.exit(2);
}
const text = readFileSync(file === '-' ? 0 : file, 'utf8');
const { snapshots } = JSON.parse(text);
if (!Array.isArray(snapshots)) {
  console.error('not a history: no "snapshots" array');
  process.exit(1);
}

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
const compact = `{"snapshots":[\n${snapshots.map((s) => JSON.stringify(s)).join(',\n')}\n]}\n`;
const indented = `${JSON.stringify({ snapshots }, null, 2)}\n`;
const counts = snapshots.map((s) => (Array.isArray(s?.functions) ? s.functions.length : 0));
const room = new Map();
for (const s of snapshots) {
  for (const f of Array.isArray(s?.functions) ? s.functions : []) {
    const name = String(f?.name ?? '(no name)');
    room.set(name, (room.get(name) ?? 0) + JSON.stringify(f).length);
  }
}
const largest = [...room].sort((a, b) => b[1] - a[1]).slice(0, 10);

console.log(`file:        ${kb(Buffer.byteLength(text))} (${Buffer.byteLength(text) > 1024 * 1024 ? 'over' : 'under'} the Contents API's 1 MB)`);
console.log(`snapshots:   ${snapshots.length} (the Action keeps the last 200)`);
console.log(`compact:     ${kb(Buffer.byteLength(compact))}`);
console.log(`indented:    ${kb(Buffer.byteLength(indented))}`);
console.log(`functions:   ${counts.length ? `${Math.min(...counts)} to ${Math.max(...counts)} per snapshot` : 'none'}`);
console.log('largest functions, summed over all snapshots (compact JSON):');
for (const [name, bytes] of largest) console.log(`  ${kb(bytes).padStart(10)}  ${name}`);
