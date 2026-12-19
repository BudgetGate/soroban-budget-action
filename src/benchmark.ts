import * as core from '@actions/core';
import * as fs from 'fs';
import * as path from 'path';

// Core's measurements in the format general benchmark tools read (#214): a JSON list of
// { name, unit, value } where a smaller value is better. github-action-benchmark calls this format
// customSmallerIsBetter. The snapshot itself does not change.

// The metrics of a core snapshot (schema 1.0 and 2.0), in the order they are written.
// pct_of_network_cap is left out: it is derived from these and the network's limits.
export const BENCHMARK_METRICS = [
  { key: 'cpu_instructions', label: 'CPU instructions', unit: 'instructions' },
  { key: 'memory_bytes', label: 'memory', unit: 'bytes' },
  { key: 'read_bytes', label: 'read bytes', unit: 'bytes' },
  { key: 'write_bytes', label: 'write bytes', unit: 'bytes' },
  { key: 'read_entries', label: 'read entries', unit: 'entries' },
  { key: 'write_entries', label: 'write entries', unit: 'entries' },
] as const;

export interface BenchmarkEntry {
  name: string;
  unit: string;
  value: number;
}

// benchmarkEntries returns one entry for each function and metric that core reported. A value core
// did not report (missing or null) is left out, never written as zero.
export function benchmarkEntries(snapshot: unknown): BenchmarkEntry[] {
  const functions = typeof snapshot === 'object' && snapshot !== null ? (snapshot as { functions?: unknown }).functions : undefined;
  if (!Array.isArray(functions)) {
    throw new Error('the snapshot has no "functions" list');
  }
  const entries: BenchmarkEntry[] = [];
  for (const fn of functions) {
    if (typeof fn !== 'object' || fn === null) continue;
    const record = fn as Record<string, unknown>;
    if (typeof record.name !== 'string' || !record.name) continue;
    for (const metric of BENCHMARK_METRICS) {
      const value = record[metric.key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        entries.push({ name: `${record.name} - ${metric.label}`, unit: metric.unit, value });
      }
    }
  }
  return entries;
}

// writeBenchmark reads the snapshot core wrote and writes the benchmark file, then sets the
// benchmark-path output. A snapshot that cannot be read is a warning and leaves the output empty.
export function writeBenchmark(snapshotPath: string, outputPath: string): void {
  try {
    const entries = benchmarkEntries(JSON.parse(fs.readFileSync(snapshotPath, 'utf8')));
    const file = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(entries, null, 2)}\n`);
    core.info(`Wrote ${entries.length} benchmark entries to ${file}.`);
    core.setOutput('benchmark-path', file);
  } catch (e) {
    core.setOutput('benchmark-path', '');
    core.warning(`Could not write the benchmark file ${outputPath}: ${e instanceof Error ? e.message : e}`);
  }
}
