// Generates the inputs and outputs tables of the documentation from action.yml (#210), so the
// README and the docs site cannot drift from the Action's declarations.
//
//   node .github/scripts/docs_tables.mjs --check README.md
//   node .github/scripts/docs_tables.mjs --write README.md
//   node .github/scripts/docs_tables.mjs --stdout
//
// --check (the default) compares every marked block in the given Markdown files with the tables
// generated from action.yml, prints a diff and the command that fixes it, and exits 1 on a
// difference. --write replaces the marked blocks. --stdout prints the two tables, for a repository
// that keeps its own markers (copy this script and run it there).
//
// A marked block in Markdown is:
//
//   <!-- inputs-table:start -->
//   ...generated rows...
//   <!-- inputs-table:end -->
//
// and the same with outputs-table. Text outside the markers (longer explanations) is left alone.
//
// The parser understands the fixed layout of this repository's action.yml: two-space indentation,
// one scalar description per input or output. It is not a general YAML parser.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function unquote(value) {
  const v = value.trim();
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  if (v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1);
  return v;
}

function escapeCell(text) {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

// readAction parses inputs and outputs from action.yml, keeping declaration order.
export function readAction(root = process.cwd()) {
  const inputs = [];
  const outputs = [];
  let block = '';
  let current;
  for (const line of fs.readFileSync(path.join(root, 'action.yml'), 'utf8').split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      block = line.trim() === 'inputs:' ? 'inputs' : line.trim() === 'outputs:' ? 'outputs' : '';
      current = undefined;
      continue;
    }
    if (!block) continue;
    const entry = /^ {2}([a-z][a-z0-9_-]*):\s*$/.exec(line);
    if (entry) {
      current = { name: entry[1], required: false, description: '' };
      (block === 'inputs' ? inputs : outputs).push(current);
      continue;
    }
    const property = /^ {4}(description|required|default):\s*(.*)$/.exec(line);
    if (property && current) {
      if (property[1] === 'description') current.description = unquote(property[2] ?? '');
      else if (property[1] === 'required') current.required = unquote(property[2] ?? '') === 'true';
      else current.default = unquote(property[2] ?? '');
    }
  }
  return { inputs, outputs };
}

export function renderInputsTable(action) {
  const rows = action.inputs.map((input) => {
    const def = input.default !== undefined ? `\`${escapeCell(input.default)}\`` : '—';
    return `| \`${input.name}\` | ${input.required ? 'Yes' : 'No'} | ${def} | ${escapeCell(input.description)} |`;
  });
  return ['| Input | Required | Default | Description |', '|-------|----------|---------|-------------|', ...rows].join('\n');
}

export function renderOutputsTable(action) {
  const rows = action.outputs.map((output) => `| \`${output.name}\` | ${escapeCell(output.description)} |`);
  return ['| Output | Description |', '|--------|-------------|', ...rows].join('\n');
}

// replaceBlock returns text with the content between the markers for kind replaced.
function replaceBlock(text, kind, table) {
  const start = `<!-- ${kind}:start -->`;
  const end = `<!-- ${kind}:end -->`;
  const a = text.indexOf(start);
  const b = text.indexOf(end);
  if (a < 0 || b < 0 || b < a) {
    throw new Error(`no ${start} ... ${end} markers; add them around the ${kind.replace('-table', '')} table`);
  }
  return `${text.slice(0, a + start.length)}\n${table}\n${text.slice(b)}`;
}

export function updateMarkdown(text, action) {
  return replaceBlock(replaceBlock(text, 'inputs-table', renderInputsTable(action)), 'outputs-table', renderOutputsTable(action));
}

// generatedBlock returns the table currently between the markers, or undefined.
export function currentBlock(text, kind) {
  const start = `<!-- ${kind}:start -->`;
  const end = `<!-- ${kind}:end -->`;
  const a = text.indexOf(start);
  const b = text.indexOf(end);
  if (a < 0 || b < 0 || b < a) return undefined;
  return text.slice(a + start.length, b).replace(/^\r?\n/, '').replace(/\r?\n$/, '');
}

// simpleDiff returns the lines that differ between the current and expected tables.
export function tableDiff(kind, current, expected) {
  const have = (current ?? '').split(/\r?\n/);
  const want = expected.split(/\r?\n/);
  const out = [];
  const max = Math.max(have.length, want.length);
  for (let i = 0; i < max; i++) {
    if (have[i] !== want[i]) {
      if (have[i] !== undefined) out.push(`- ${have[i]}`);
      if (want[i] !== undefined) out.push(`+ ${want[i]}`);
    }
  }
  return out.length ? `${kind} differs:\n${out.join('\n')}` : '';
}

function main() {
  const args = process.argv.slice(2);
  const mode = args.includes('--write') ? 'write' : args.includes('--stdout') ? 'stdout' : 'check';
  const root = path.resolve(process.cwd());
  const action = readAction(root);
  if (mode === 'stdout') {
    process.stdout.write(`${renderInputsTable(action)}\n\n${renderOutputsTable(action)}\n`);
    return;
  }
  const files = args.filter((a) => !a.startsWith('--'));
  const targets = files.length ? files : ['README.md'];
  let failed = false;
  for (const file of targets) {
    const full = path.resolve(root, file);
    const text = fs.readFileSync(full, 'utf8');
    if (mode === 'write') {
      fs.writeFileSync(full, updateMarkdown(text, action));
      console.log(`updated ${file}`);
      continue;
    }
    const problems = [];
    for (const [kind, expected] of [['inputs-table', renderInputsTable(action)], ['outputs-table', renderOutputsTable(action)]]) {
      const current = currentBlock(text, kind);
      if (current === undefined) {
        problems.push(`${file}: no <!-- ${kind}:start --> ... <!-- ${kind}:end --> markers`);
      } else {
        const diff = tableDiff(kind, current, expected);
        if (diff) problems.push(`${file}: ${diff}`);
      }
    }
    if (problems.length) {
      failed = true;
      console.log(problems.join('\n\n'));
      console.log(`\nFix with: node .github/scripts/docs_tables.mjs --write ${file}`);
    } else {
      console.log(`ok   ${file}: inputs and outputs tables match action.yml`);
    }
  }
  if (failed) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
