import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

export function normalizeVersion(input) {
  return String(input || '').trim().replace(/^v/, '');
}

export function extractChangelogSection(changelogContent, version) {
  const ver = normalizeVersion(version);
  if (!ver) {
    return null;
  }
  const lines = changelogContent.split(/\r?\n/);
  const headingRe = new RegExp(`^##\\s+\\[?v?${ver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]?(?:\\s|$)`);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headingRe.test(lines[i])) {
      start = i + 1;
      break;
    }
  }
  if (start === -1) {
    return null;
  }
  let end = lines.length;
  for (let i = start; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n').trim();
}

export function checkReleaseMetadata({ targetVersion, packageVersion, lockVersion, changelogContent }) {
  const errors = [];
  const expected = normalizeVersion(targetVersion || packageVersion);

  if (!expected) {
    errors.push('No version provided and package.json has no version.');
  }
  if (normalizeVersion(packageVersion) !== expected) {
    errors.push(`package.json version (${packageVersion}) does not match target (${expected}).`);
  }
  if (lockVersion !== undefined && normalizeVersion(lockVersion) !== expected) {
    errors.push(`package-lock.json version (${lockVersion}) does not match target (${expected}).`);
  }

  const section = extractChangelogSection(changelogContent, expected);
  if (section === null) {
    errors.push(`CHANGELOG.md has no section for v${expected}.`);
  } else if (section.length === 0) {
    errors.push(`CHANGELOG.md section for v${expected} is empty.`);
  }

  return { ok: errors.length === 0, version: expected, section: section || '', errors };
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const versionArg = args.find((a) => !a.startsWith('--'));

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
  const changelogContent = fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');

  const result = checkReleaseMetadata({
    targetVersion: versionArg || pkg.version,
    packageVersion: pkg.version,
    lockVersion: lock.version,
    changelogContent,
  });

  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`ERROR: ${err}`);
    }
    process.exit(1);
  }

  if (dryRun) {
    console.log(`## [v${result.version}]\n\n${result.section}`);
  } else {
    console.log(`OK: v${result.version} matches package.json, package-lock.json, and CHANGELOG.md.`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
