#!/usr/bin/env node
// Stands in for soroban-budget-core in CI's end-to-end job: it exits with FAKE_CORE_EXIT.
const fs = require('fs');

const args = process.argv.slice(2);
const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

const baseline = valueOf('--baseline');
const snapshot = valueOf('--output-json');
if (!baseline || !fs.existsSync(baseline) || valueOf('--fixture') !== 'fixture.json' || !snapshot) {
  console.error(`fake core: unexpected arguments: ${args.join(' ')}`);
  process.exit(99);
}

const exitCode = Number(process.env.FAKE_CORE_EXIT);
if (exitCode > 1) {
  console.error('fake core: could not compare');
} else {
  fs.writeFileSync(snapshot, '{"schema_version":"2.0","functions":[]}\n');
  console.log(`Fake report for exit code ${exitCode}.`);
}
process.exitCode = exitCode;
