import * as fs from 'fs';
import * as path from 'path';
import { run } from '../src/run';
import { mockCreateComment, mockExec, mockGetInput, mockSaveCache, mockSetFailed, mockSetOutput } from './helpers/mocks';

// action.yml, the README and examples/ are written by hand. These tests check them against each
// other and against the inputs and outputs the code reads and sets (#71).
//
// The parsers below only understand the fixed layout of these files: two-space indentation in
// action.yml, the README's Markdown tables, and `with:` blocks in the examples. They are not YAML
// parsers; if the repository ever takes a YAML dependency, replace them with it.

const ROOT = path.join(__dirname, '..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

interface Declared {
  required: boolean;
  // undefined when action.yml declares no default.
  default?: string;
}

// unquote reads a scalar as action.yml writes it: 'single' (with '' for '), "double" or bare.
function unquote(value: string): string {
  const v = value.trim();
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  if (v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1);
  return v;
}

// declarations returns the entries of a top-level block of action.yml (inputs or outputs). Only
// that block is read: it ends at the next line that starts in the first column.
function declarations(block: 'inputs' | 'outputs'): Map<string, Declared> {
  const entries = new Map<string, Declared>();
  let inBlock = false;
  let current: Declared | undefined;
  for (const line of read('action.yml').split('\n')) {
    if (/^\S/.test(line)) {
      inBlock = line.trim() === `${block}:`;
      continue;
    }
    if (!inBlock) continue;
    const entry = /^ {2}([a-z][a-z0-9_-]*):\s*$/.exec(line);
    if (entry) {
      current = { required: false };
      entries.set(entry[1] ?? '', current);
      continue;
    }
    const property = /^ {4}(required|default):\s*(.*)$/.exec(line);
    if (property && current) {
      if (property[1] === 'required') current.required = unquote(property[2] ?? '') === 'true';
      else current.default = unquote(property[2] ?? '');
    }
  }
  return entries;
}

interface Documented {
  required: boolean;
  // The cell's value when it starts with `code`; undefined for "—" or a description.
  default?: string;
}

// readmeTable returns the rows of the README table whose header starts with `| <first> |`.
function readmeTable(first: 'Input' | 'Output'): Map<string, Documented & { cells: string[] }> {
  const rows = new Map<string, Documented & { cells: string[] }>();
  const lines = read('README.md').split('\n');
  const start = lines.findIndex((l) => l.startsWith(`| ${first} |`));
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith('|')) break;
    const cells = line.replace(/^\|\s*/, '').replace(/\s*\|\s*$/, '').split(/\s+\|\s+/);
    const name = /^`([^`]+)`$/.exec(cells[0] ?? '')?.[1] ?? cells[0] ?? '';
    const def = first === 'Input' ? /^`([^`]*)`/.exec(cells[2] ?? '')?.[1] : undefined;
    rows.set(name, { required: cells[1] === 'Yes', default: def, cells });
  }
  return rows;
}

// sourceNames returns the literal names passed to core.<fn>('…') anywhere in src/.
function sourceNames(fn: 'getInput' | 'setOutput'): Set<string> {
  const names = new Set<string>();
  const dir = path.join(ROOT, 'src');
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    for (const m of fs.readFileSync(path.join(dir, file), 'utf8').matchAll(new RegExp(`core\\.${fn}\\(\\s*'([^']+)'`, 'g'))) {
      names.add(m[1] ?? '');
    }
  }
  return names;
}

// exampleInputs returns, per example workflow, the inputs its Budget Gate steps pass under `with:`.
function exampleInputs(): Array<{ file: string; line: number; input: string }> {
  const used: Array<{ file: string; line: number; input: string }> = [];
  const dir = path.join(ROOT, 'examples');
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.yml'))) {
    const file = `examples/${name}`;
    const lines = read(file).split('\n');
    lines.forEach((line, i) => {
      if (!/uses:\s*['"]?BudgetGate\/soroban-budget-action@/.test(line)) return;
      // The step's keys (uses:, with:, …) start at this column.
      const lead = /^(\s*)(- )?/.exec(line);
      const keyIndent = (lead?.[1]?.length ?? 0) + (lead?.[2] ? 2 : 0);
      let inWith = false;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j] ?? '';
        if (!next.trim() || next.trim().startsWith('#')) continue;
        const indent = /^(\s*)/.exec(next)?.[1]?.length ?? 0;
        // Less indented, or the next list item: the step has ended.
        if (indent < keyIndent || (indent === keyIndent - 2 && next.trimStart().startsWith('- '))) break;
        if (indent === keyIndent) {
          inWith = /^\s*with:\s*$/.test(next);
          continue;
        }
        const key = /^\s*([a-z][a-z0-9_-]*):/.exec(next)?.[1];
        if (inWith && key && indent === keyIndent + 2) used.push({ file, line: j + 1, input: key });
      }
    });
  }
  return used;
}

// actionRun runs the Action as a pull request whose core exits 0, and returns everything it did
// that a user could see, as JSON. The comment footer's time is masked: it is the only part that
// differs between two runs.
async function actionRun(inputs: Record<string, string>): Promise<string> {
  jest.clearAllMocks();
  mockGetInput.mockImplementation((name: string) => inputs[name] ?? '');
  mockExec.mockImplementation(async (_cmd: string, _args: string[], options?: { listeners?: { stdout?: (b: Buffer) => void } }) => {
    options?.listeners?.stdout?.(Buffer.from('| f | CPUInstructions | 1 | 1 | 0 | 0.00% | 0.00% | ✅ PASS |'));
    return 0;
  });
  await run();
  return JSON.stringify({
    exec: mockExec.mock.calls.map((c) => [c[0], c[1]]),
    outputs: mockSetOutput.mock.calls,
    failed: mockSetFailed.mock.calls,
    comments: mockCreateComment.mock.calls,
    saved: mockSaveCache.mock.calls,
  }).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<time>');
}

describe('action.yml', () => {
  // GitHub refuses to load an action.yml with a repeated key, so every step that uses the Action
  // fails before it starts; jest never loads the file that way, so check it here.
  it('repeats no key inside an input or output', () => {
    const yml = fs.readFileSync(path.join(__dirname, '..', 'action.yml'), 'utf8');
    const repeated: string[] = [];
    let block = '';
    let seen = new Set<string>();
    for (const line of yml.split('\n')) {
      const entry = /^  ([A-Za-z0-9_-]+):/.exec(line);
      if (entry || /^\S/.test(line)) {
        block = entry ? entry[1] : '';
        seen = new Set();
        continue;
      }
      const key = /^    ([A-Za-z0-9_-]+):/.exec(line)?.[1];
      if (block && key) {
        if (seen.has(key)) repeated.push(`${block}.${key}`);
        seen.add(key);
      }
    }
    expect(repeated).toEqual([]);
  });

  const inputs = declarations('inputs');
  const outputs = declarations('outputs');

  it('runs the committed bundle on Node 24', () => {
    // A11 (node24) and A22 (the committed dist/index.js is what users run).
    expect(read('action.yml')).toMatch(/^ {2}using: 'node24'$/m);
    expect(read('action.yml')).toMatch(/^ {2}main: 'dist\/index\.js'$/m);
  });

  it('declares every input the code reads, and reads every input it declares', async () => {
    // Names read in a real run (including any built at run time) and the literal names in src/,
    // which also covers inputs read only on some paths.
    await actionRun({ 'github-token': 'fake-token' });
    const read = new Set([...sourceNames('getInput'), ...mockGetInput.mock.calls.map((c) => String(c[0]))]);
    const problems = [
      ...[...read].filter((n) => !inputs.has(n)).map((n) => `action.yml: the code reads input "${n}"; declare it under inputs: with a description, or stop reading it.`),
      ...[...inputs.keys()].filter((n) => !read.has(n)).map((n) => `action.yml: input "${n}" is declared but the code never reads it; remove it, or read it with core.getInput('${n}').`),
    ];
    expect(problems).toEqual([]);
  });

  it('declares every output the code sets, and sets every output it declares', async () => {
    await actionRun({ 'github-token': 'fake-token' });
    await actionRun({ comment: 'sometimes' }); // an invalid input: the step fails before core runs
    const set = new Set([...sourceNames('setOutput'), ...mockSetOutput.mock.calls.map((c) => String(c[0]))]);
    const problems = [
      ...[...set].filter((n) => !outputs.has(n)).map((n) => `action.yml: the code sets output "${n}"; declare it under outputs: with a description.`),
      ...[...outputs.keys()].filter((n) => !set.has(n)).map((n) => `action.yml: output "${n}" is declared but the code never sets it; remove it, or set it with core.setOutput('${n}', …).`),
    ];
    expect(problems).toEqual([]);
  });

  it('matches the README tables: names, required and defaults', () => {
    const readmeInputs = readmeTable('Input');
    const readmeOutputs = readmeTable('Output');
    const problems: string[] = [];
    for (const [name, declared] of inputs) {
      const row = readmeInputs.get(name);
      if (!row) {
        problems.push(`README.md: add a row for input \`${name}\` to the inputs table (it is in action.yml).`);
        continue;
      }
      if (row.required !== declared.required) {
        problems.push(`README.md: input \`${name}\` is ${declared.required ? '' : 'not '}required in action.yml; write ${declared.required ? 'Yes' : 'No'} in its Required column.`);
      }
      if (declared.default !== undefined && row.default !== declared.default) {
        problems.push(`README.md: input \`${name}\` defaults to \`${declared.default}\` in action.yml; write that in its Default column, not "${row.cells[2]}".`);
      }
    }
    for (const name of readmeInputs.keys()) {
      if (!inputs.has(name)) problems.push(`README.md: input \`${name}\` is not in action.yml; remove its row or declare it.`);
    }
    for (const name of outputs.keys()) {
      if (!readmeOutputs.has(name)) problems.push(`README.md: add a row for output \`${name}\` to the outputs table (it is in action.yml).`);
    }
    for (const name of readmeOutputs.keys()) {
      if (!outputs.has(name)) problems.push(`README.md: output \`${name}\` is not in action.yml; remove its row or declare it.`);
    }
    expect(problems).toEqual([]);
  });

  it('is only given inputs that exist in the examples', () => {
    const used = exampleInputs();
    // The parser must find the steps, or this test would pass on nothing.
    expect(used.length).toBeGreaterThan(5);
    const problems = used
      .filter((u) => !inputs.has(u.input))
      .map((u) => `${u.file}:${u.line}: input "${u.input}" is not in action.yml; rename it to a declared input or remove it.`);
    expect(problems).toEqual([]);
  });

  // The runner fills in action.yml's default; the code sees an empty string when a test, or an
  // older runner, does not. The two must behave the same. Exceptions, with the reason:
  const RUNNER_ONLY: Record<string, string> = {
    // An expression only the runner evaluates.
    'github-token': 'the default is ${{ github.token }}',
    // Empty on purpose means "use binary-path or ./budget-core", so a workflow can turn the download off.
    'binary-version': 'an empty value turns the download off',
  };
  // Inputs with no default in action.yml: the code applies these itself, and the generated
  // description says so (#210).
  const README_ONLY_DEFAULTS: Record<string, string> = {
    'new-path': 'new.json',
    'binary-path': './budget-core',
  };

  it('behaves the same with an input left empty as with its documented default', async () => {
    const readmeInputs = readmeTable('Input');
    const defaults = new Map<string, string>();
    for (const [name, declared] of inputs) {
      const value = declared.default ?? README_ONLY_DEFAULTS[name] ?? readmeInputs.get(name)?.default;
      if (value !== undefined && !(name in RUNNER_ONLY)) defaults.set(name, value);
    }
    // The defaults the code applies itself (new-path, binary-path) are in README_ONLY_DEFAULTS.
    expect([...defaults.keys()]).toEqual(expect.arrayContaining(['baseline-path', 'new-path', 'binary-path', 'comment', 'save-on', 'execute']));
    const problems: string[] = [];
    for (const [name, value] of defaults) {
      const empty = await actionRun({ 'github-token': 'fake-token' });
      const explicit = await actionRun({ 'github-token': 'fake-token', [name]: value });
      if (empty !== explicit) {
        problems.push(`input "${name}": an empty value does not behave like its default "${value}"; make the code's fallback for core.getInput('${name}') match action.yml and the README.`);
      }
    }
    expect(problems).toEqual([]);
  });
});
