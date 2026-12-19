import * as fs from 'fs';

// The snapshot versions this Action reads, from soroban-budget-core's SCHEMA.md: core writes 2.0
// and still reads 1.0. Consumers must refuse any other version rather than guess at its fields.
export const SUPPORTED_SCHEMA_VERSIONS = ['1.0', '2.0'];

// Metric fields of a function and whether SCHEMA.md allows null for them. A field that is present
// must be a finite number of at least 0; memory_bytes may be null in 2.0, and the entry counts are
// null or absent in snapshots written before they existed.
const METRICS: Record<string, boolean> = {
  cpu_instructions: false,
  read_bytes: false,
  write_bytes: false,
  pct_of_network_cap: false,
  memory_bytes: true,
  read_entries: true,
  write_entries: true,
};

export type SnapshotCheck = { ok: true; version: string; functions: number } | { ok: false; reason: string };

// checkSnapshot checks that data is a snapshot core reads (#199): a supported schema_version, a
// functions array with at least one function, a unique non-empty name for each, and metrics that
// are numbers. It does not judge the measured values themselves: whether a cost is right is what
// the comparison is for.
export function checkSnapshot(data: unknown): SnapshotCheck {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { ok: false, reason: 'it is not a JSON object' };
  const { schema_version: version, functions } = data as { schema_version?: unknown; functions?: unknown };
  if (typeof version !== 'string' || !SUPPORTED_SCHEMA_VERSIONS.includes(version)) {
    return { ok: false, reason: `its schema_version is ${JSON.stringify(version ?? null)}; this Action reads ${SUPPORTED_SCHEMA_VERSIONS.join(' and ')}` };
  }
  if (!Array.isArray(functions)) return { ok: false, reason: 'it has no functions array' };
  if (functions.length === 0) return { ok: false, reason: 'it has no functions' };
  const names = new Set<string>();
  for (let i = 0; i < functions.length; i++) {
    const fn: unknown = functions[i];
    const where = `functions[${i}]`;
    if (typeof fn !== 'object' || fn === null || Array.isArray(fn)) return { ok: false, reason: `${where} is not an object` };
    const { name } = fn as { name?: unknown };
    if (typeof name !== 'string' || name === '') return { ok: false, reason: `${where} has no name` };
    if (names.has(name)) return { ok: false, reason: `the name ${JSON.stringify(name)} is used by two functions; core compares functions by name` };
    names.add(name);
    for (const [field, nullable] of Object.entries(METRICS)) {
      if (!(field in fn)) continue;
      const value = (fn as Record<string, unknown>)[field];
      if (value === null && nullable) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return { ok: false, reason: `${where} (${name}) has ${field} ${JSON.stringify(value)}, not a number of at least 0` };
      }
    }
  }
  return { ok: true, version, functions: functions.length };
}

// checkSnapshotFile reads and checks a snapshot file.
export function checkSnapshotFile(file: string): SnapshotCheck {
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { ok: false, reason: e instanceof SyntaxError ? `it is not valid JSON (${e.message})` : `it could not be read (${e instanceof Error ? e.message : String(e)})` };
  }
  return checkSnapshot(data);
}

// countFunctions returns the number of functions in a snapshot file, or undefined when it has none
// that can be counted.
export function countFunctions(file: string): number | undefined {
  try {
    const functions = (JSON.parse(fs.readFileSync(file, 'utf8')) as { functions?: unknown }).functions;
    return Array.isArray(functions) ? functions.length : undefined;
  } catch {
    return undefined;
  }
}

// A snapshot with fewer than this share of the baseline's functions is still saved, with a warning.
export const FEWER_FUNCTIONS_SHARE = 0.5;
