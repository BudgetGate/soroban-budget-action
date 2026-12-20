import * as core from '@actions/core';
import * as fs from 'fs';
import * as path from 'path';
import { benchmarkEntries } from '../src/benchmark';
import { run } from '../src/run';
import { mockExec, mockGetInput, mockSetOutput, snapshotOf, fixtureSnapshot } from './helpers/mocks';

// The measurements as a file for benchmark tracking tools (#214).
describe('benchmark-path', () => {
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  const output = () => mockSetOutput.mock.calls.filter(([n]) => n === 'benchmark-path').map(([, v]) => v as string).at(-1);
  // A schema 2.0 snapshot as core writes it, with a value core could not measure (null).
  const SNAPSHOT = {
    schema_version: '2.0',
    network: 'testnet',
    functions: [
      { name: 'bump', fixture_id: 'counter_bump', cpu_instructions: 291573, memory_bytes: null, read_bytes: 0, write_bytes: 80, read_entries: 3, write_entries: 1, pct_of_network_cap: 0.75 },
      { name: 'mint', fixture_id: 'mint', cpu_instructions: 1000, memory_bytes: 500 },
    ],
  };
  const coreWrites = (exitCode: number, snapshot: unknown = SNAPSHOT) =>
    mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
      fs.writeFileSync(snapshotOf(args), JSON.stringify(snapshot));
      return exitCode;
    });

  it.each([0, 1])('writes one entry per function and metric and sets the output when core exits %i', async (exitCode) => {
    mockGetInput.mockImplementation(inputs({ 'benchmark-path': 'out/benchmark.json' }));
    coreWrites(exitCode);

    await run();

    expect(output()).toBe(path.resolve('out/benchmark.json'));
    expect(JSON.parse(fs.readFileSync('out/benchmark.json', 'utf8'))).toEqual([
      { name: 'bump - CPU instructions', unit: 'instructions', value: 291573 },
      { name: 'bump - read bytes', unit: 'bytes', value: 0 },
      { name: 'bump - write bytes', unit: 'bytes', value: 80 },
      { name: 'bump - read entries', unit: 'entries', value: 3 },
      { name: 'bump - write entries', unit: 'entries', value: 1 },
      { name: 'mint - CPU instructions', unit: 'instructions', value: 1000 },
      { name: 'mint - memory', unit: 'bytes', value: 500 },
    ]);
  });

  it('leaves out values that were not reported, never writing zero for them', () => {
    const entries = benchmarkEntries({ functions: [{ name: 'f', cpu_instructions: null, memory_bytes: 'n/a', read_bytes: Number.NaN, write_bytes: 0 }] });
    expect(entries).toEqual([{ name: 'f - write bytes', unit: 'bytes', value: 0 }]);
  });

  it('does not change the snapshot', async () => {
    mockGetInput.mockImplementation(inputs({ 'benchmark-path': 'benchmark.json' }));
    coreWrites(0);

    await run();

    expect(JSON.parse(fs.readFileSync(fixtureSnapshot(), 'utf8'))).toEqual(SNAPSHOT);
  });

  it('is off when empty', async () => {
    mockGetInput.mockImplementation(inputs());
    coreWrites(0);

    await run();

    expect(output()).toBeUndefined();
    expect(fs.existsSync('benchmark.json')).toBe(false);
  });

  it('writes nothing when core could not compare', async () => {
    mockGetInput.mockImplementation(inputs({ 'benchmark-path': 'benchmark.json' }));
    mockExec.mockResolvedValue(2);

    await run();

    expect(fs.existsSync('benchmark.json')).toBe(false);
    expect(output()).toBeUndefined();
  });

  it('warns and leaves the output empty when the snapshot cannot be read, without failing the step', async () => {
    mockGetInput.mockImplementation(inputs({ 'benchmark-path': 'benchmark.json' }));
    coreWrites(0, { schema_version: '2.0' });

    await run();

    expect(output()).toBe('');
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Could not write the benchmark file benchmark.json: the snapshot has no "functions" list'));
    expect(core.setFailed).not.toHaveBeenCalled();
  });
});
