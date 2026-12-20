import fs from 'fs';
import path from 'path';

const root = process.cwd();

function readActionInputs() {
  const raw = fs.readFileSync(path.join(root, 'action.yml'), 'utf8');
  const inputs = new Set();
  let inInputs = false;
  for (const line of raw.split(/\r?\n/)) {
    if (/^inputs:\s*$/.test(line)) {
      inInputs = true;
      continue;
    }
    if (inInputs && /^\S/.test(line) && !/^\s*#/.test(line)) {
      break;
    }
    if (inInputs) {
      const m = line.match(/^  ([a-zA-Z0-9_-]+):\s*$/);
      if (m) inputs.add(m[1]);
    }
  }
  return inputs;
}

function collectYamlFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectYamlFiles(full));
    } else if (/\.ya?ml$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function extractReadmeYamlBlocks() {
  const readmePath = path.join(root, 'README.md');
  if (!fs.existsSync(readmePath)) return [];
  const raw = fs.readFileSync(readmePath, 'utf8');
  const blocks = [];
  const re = /```ya?ml\r?\n([\s\S]*?)```/g;
  let m;
  let idx = 0;
  while ((m = re.exec(raw)) !== null) {
    idx += 1;
    blocks.push({ label: `README.md#yaml-block-${idx}`, content: m[1] });
  }
  return blocks;
}

function checkContent(label, content, validInputs, errors, { checkPinned = false } = {}) {
  const lines = content.split(/\r?\n/);

  // 1. Check `with:` inputs for BudgetGate/soroban-budget-action or `./`
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const usesMatch = line.match(/^(\s*)(?:-\s*)?uses:\s*['"]?([^\s'"#]+)/);
    if (usesMatch) {
      const usesTarget = usesMatch[2];
      if (
        checkPinned &&
        !usesTarget.startsWith('./') &&
        !usesTarget.startsWith('BudgetGate/')
      ) {
        const atIdx = usesTarget.lastIndexOf('@');
        const ref = atIdx >= 0 ? usesTarget.slice(atIdx + 1) : '';
        if (!/^[0-9a-f]{40}$/.test(ref)) {
          errors.push(`${label}:${i + 1}: third-party action "${usesTarget}" must be pinned to a 40-char commit SHA`);
        }
      }

      if (usesTarget.startsWith('BudgetGate/soroban-budget-action') || usesTarget === './') {
        const stepIndent = usesMatch[1].length;
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j];
          if (!next.trim() || /^\s*#/.test(next)) continue;
          const indent = next.match(/^(\s*)/)[1].length;
          if (indent <= stepIndent && !next.trimStart().startsWith('-')) break;
          if (indent === stepIndent && next.trimStart().startsWith('-')) break;
          const withMatch = next.match(/^(\s*)with:\s*$/);
          if (withMatch) {
            const withIndent = withMatch[1].length;
            for (let k = j + 1; k < lines.length; k++) {
              const wline = lines[k];
              if (!wline.trim() || /^\s*#/.test(wline)) continue;
              const wIndent = wline.match(/^(\s*)/)[1].length;
              if (wIndent <= withIndent) break;
              if (wIndent === withIndent + 2) {
                const keyMatch = wline.match(/^\s*([a-zA-Z0-9_-]+):\s*/);
                if (keyMatch && !validInputs.has(keyMatch[1])) {
                  errors.push(`${label}:${k + 1}: unknown input "${keyMatch[1]}" for ${usesTarget} (not in action.yml)`);
                }
              }
            }
          }
        }
      }
    }

    // 2. Check for untrusted PR/issue context directly interpolated in `run:` scripts
    const untrusted = /\$\{\{\s*github\.(event\.(pull_request\.(title|body)|issue\.(title|body)|comment\.body)|head_ref)\s*\}\}/;
    if (untrusted.test(line)) {
      errors.push(`${label}:${i + 1}: untrusted GitHub event expression interpolated directly; pass via env: instead`);
    }
  }
}

const validInputs = readActionInputs();
const errors = [];

for (const file of collectYamlFiles(path.join(root, '.github/workflows'))) {
  const rel = path.relative(root, file);
  checkContent(rel, fs.readFileSync(file, 'utf8'), validInputs, errors, { checkPinned: true });
}

for (const file of collectYamlFiles(path.join(root, 'examples'))) {
  const rel = path.relative(root, file);
  checkContent(rel, fs.readFileSync(file, 'utf8'), validInputs, errors, { checkPinned: false });
}

for (const block of extractReadmeYamlBlocks()) {
  checkContent(block.label, block.content, validInputs, errors, { checkPinned: false });
}

if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`ok: checked workflows, examples, and README YAML blocks against ${validInputs.size} action.yml inputs`);
