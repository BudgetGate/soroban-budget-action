import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

export function parseLicensesTxt(content) {
  const trimmed = content.trim();
  if (!trimmed) {
    return [];
  }
  return trimmed.split(/\r?\n\r?\n\r?\n+/).map((block) => {
    const lines = block.trim().split(/\r?\n/);
    const name = (lines[0] || '').trim();
    const license = (lines[1] || '').trim();
    const text = lines.slice(2).join('\n').trim();
    return { name, license, text };
  });
}

export function checkLicenses(licensesContent, allowedMap) {
  const packages = parseLicensesTxt(licensesContent);
  if (packages.length === 0) {
    return { ok: false, packages: [], errors: ['dist/licenses.txt contains no bundled packages.'] };
  }

  const errors = [];
  for (const pkg of packages) {
    if (!pkg.name) {
      errors.push('Found a license block with a missing package name.');
      continue;
    }
    if (!pkg.license || pkg.license.toUpperCase() === 'UNKNOWN' || pkg.license.toUpperCase() === 'UNLICENSED') {
      errors.push(`${pkg.name}: missing or unclear license (${JSON.stringify(pkg.license || '')}).`);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(allowedMap, pkg.license)) {
      errors.push(`${pkg.name}: license "${pkg.license}" is not in .github/allowed-licenses.json.`);
    }
    if (!pkg.text) {
      errors.push(`${pkg.name}: license text is missing in dist/licenses.txt.`);
    }
  }

  return { ok: errors.length === 0, packages, errors };
}

function main() {
  const licensesPath = process.argv[2] || path.join(repoRoot, 'dist/licenses.txt');
  const allowedPath = path.join(repoRoot, '.github/allowed-licenses.json');

  const licensesContent = fs.readFileSync(licensesPath, 'utf8');
  const allowedConfig = JSON.parse(fs.readFileSync(allowedPath, 'utf8'));
  const result = checkLicenses(licensesContent, allowedConfig.allowed || {});

  for (const pkg of result.packages) {
    console.log(`${pkg.name}: ${pkg.license}`);
  }

  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`ERROR: ${err}`);
    }
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
