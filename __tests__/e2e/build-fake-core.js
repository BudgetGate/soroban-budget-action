// Builds the fake core into __tests__/e2e/bin (not committed) as something the runner can execute:
// a script with a shebang on Linux and macOS, a .cmd that calls Node on Windows.
const fs = require('fs');
const path = require('path');

const bin = path.join(__dirname, 'bin');
const source = path.join(__dirname, 'fake-core.js');
fs.mkdirSync(bin, { recursive: true });

if (process.platform === 'win32') {
  fs.writeFileSync(path.join(bin, 'budget-core.cmd'), `@node "${source}" %*\r\n`);
} else {
  const target = path.join(bin, 'budget-core');
  fs.copyFileSync(source, target);
  fs.chmodSync(target, 0o755);
}
