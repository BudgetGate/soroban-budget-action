import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { checkedHistory, serializeHistory } from '../src/history';

// history.json is compact, one snapshot per line (#193).
describe('the history file format', () => {
  const snap = (sha: string, n = 3) => ({
    schema_version: '2.0', network: 'testnet', generated_at: '2026-11-01T00:00:00Z', commit_sha: sha,
    functions: Array.from({ length: n }, (_, i) => ({ name: `f${i}`, fixture_id: `x${i}`, cpu_instructions: 291573 + i, memory_bytes: null, read_bytes: 0, write_bytes: 80, read_entries: 3, write_entries: 1, pct_of_network_cap: 0.75 })),
  });

  it('writes one snapshot per line, with no other whitespace', () => {
    const snapshots = [snap('a'), snap('b'), snap('c')];
    const text = serializeHistory(snapshots);
    const lines = text.split('\n');
    expect(lines[0]).toBe('{"snapshots":[');
    expect(lines.slice(1, 4)).toEqual([`${JSON.stringify(snapshots[0])},`, `${JSON.stringify(snapshots[1])},`, JSON.stringify(snapshots[2])]);
    expect(lines.slice(4)).toEqual([']}', '']);
  });

  it('is the same JSON value, so the dashboard and other readers parse it unchanged', () => {
    const snapshots = [snap('a'), snap('b', 0)];
    expect(JSON.parse(serializeHistory(snapshots))).toEqual({ snapshots });
    expect(JSON.parse(serializeHistory([]))).toEqual({ snapshots: [] });
    expect(checkedHistory(serializeHistory(snapshots), 'b')).toEqual(snapshots);
  });

  it('converts an indented file without losing data', () => {
    const old = `${JSON.stringify({ snapshots: [snap('a'), snap('b')] }, null, 2)}\n`;
    const converted = serializeHistory(checkedHistory(old, 'budgetgate-history'));
    expect(JSON.parse(converted)).toEqual(JSON.parse(old));
    expect(converted.length).toBeLessThan(old.length * 0.7);
  });

  it('keeps a 200-snapshot history of a 20-function contract under the Contents API limit of 1 MB', () => {
    const snapshots = Array.from({ length: 200 }, (_, i) => snap(`${i}`.padStart(40, '0'), 20));
    expect(Buffer.byteLength(serializeHistory(snapshots))).toBeLessThan(1024 * 1024);
    expect(Buffer.byteLength(JSON.stringify({ snapshots }, null, 2))).toBeGreaterThan(1024 * 1024);
  });

  it('is described by scripts/history-stats.mjs', () => {
    fs.writeFileSync('history.json', `${JSON.stringify({ snapshots: [snap('a', 2), snap('b', 5)] }, null, 2)}\n`);
    const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'history-stats.mjs'), 'history.json'], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('snapshots:   2 (the Action keeps the last 200)');
    expect(result.stdout).toContain('functions:   2 to 5 per snapshot');
    expect(result.stdout).toMatch(/largest functions[^\n]*\n\s+[\d.]+ KB {2}f0/);
  });
});
