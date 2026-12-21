import * as fs from 'fs';
import { formatMessage } from './i18n';

// At most this many names are listed per group; the rest are counted.
const MAX_NAMES = 5;

interface Fn {
  name: string;
  pct?: number;
}

// readFunctions returns the functions of a snapshot file, or undefined when it cannot be read.
// Only names and pct_of_network_cap are used: judging cost belongs to core.
function readFunctions(file: string): Fn[] | undefined {
  try {
    const functions = (JSON.parse(fs.readFileSync(file, 'utf8')) as { functions?: unknown }).functions;
    if (!Array.isArray(functions)) return undefined;
    return functions
      .filter((f): f is { name: string; pct_of_network_cap?: unknown } => typeof f?.name === 'string' && f.name !== '')
      .map((f) => ({ name: f.name, pct: typeof f.pct_of_network_cap === 'number' && Number.isFinite(f.pct_of_network_cap) ? f.pct_of_network_cap : undefined }));
  } catch {
    return undefined;
  }
}

// Names come from a fixture: inline-code safe, one line, and no mentions.
const safeName = (name: string): string => `\`${name.replace(/[`\r\n]/g, "'").replace(/@(?=[A-Za-z0-9_-])/g, '@\u200b')}\``;

function list(language: string, items: string[]): string {
  const shown = items.slice(0, MAX_NAMES).join(', ');
  return items.length > MAX_NAMES ? `${shown}, ${formatMessage(language, 'functionsMore', { n: items.length - MAX_NAMES })}` : shown;
}

// functionChangesNote returns one report line naming the functions a pull request adds or removes,
// with the new ones' pct_of_network_cap, or '' when nothing changed or either snapshot cannot be
// read. It never judges a cost and does not change the result. An empty baseline gives '' because
// every function would be new.
export function functionChangesNote(baselinePath: string, snapshotPath: string, language: string): string {
  const before = readFunctions(baselinePath);
  const after = readFunctions(snapshotPath);
  if (!before?.length || !after) return '';
  const old = new Set(before.map((f) => f.name));
  const now = new Set(after.map((f) => f.name));
  const added = after.filter((f) => !old.has(f.name));
  const removed = before.filter((f) => !now.has(f.name));
  const parts: string[] = [];
  if (added.length) {
    const items = added.map((f) => (f.pct === undefined ? safeName(f.name) : `${safeName(f.name)} (${formatMessage(language, 'functionsCap', { pct: String(f.pct) })})`));
    parts.push(formatMessage(language, 'functionsAdded', { list: list(language, items) }));
  }
  if (removed.length) parts.push(formatMessage(language, 'functionsRemoved', { list: list(language, removed.map((f) => safeName(f.name))) }));
  return parts.length ? formatMessage(language, 'functionChangesLine', { parts: parts.join('; ') }) : '';
}
