import * as fs from 'fs';
import { functionChangesNote } from '../src/function-changes';
import { run } from '../src/run';
import { mockCreateComment, mockExec, mockGetInput, mockSetFailed, mockSetOutput, snapshotOf } from './helpers/mocks';

// A pull request that adds or removes functions says so on the first line of the report (#198).
describe('functions added or removed by a pull request', () => {
  const snap = (...fns: Array<[string, number?]>) =>
    JSON.stringify({ schema_version: '2.0', functions: fns.map(([name, pct]) => ({ name, cpu_instructions: 1, ...(pct === undefined ? {} : { pct_of_network_cap: pct }) })) });
  const note = (before: string, after: string, language = 'en') => {
    fs.writeFileSync('before.json', before);
    fs.writeFileSync('after.json', after);
    return functionChangesNote('before.json', 'after.json', language);
  };

  it('names new functions with their share of the network cap, and removed ones', () => {
    expect(note(snap(['kept'], ['gone']), snap(['kept'], ['fresh', 2.5]))).toBe(
      '> **Functions changed in this pull request:** new `fresh` (2.5% of the network cap); removed `gone`.',
    );
  });

  it('says nothing when the two snapshots have the same functions', () => {
    expect(note(snap(['a'], ['b']), snap(['b'], ['a']))).toBe('');
  });

  it('says nothing against an empty or unreadable baseline, where everything would be new', () => {
    expect(note(snap(), snap(['a']))).toBe('');
    expect(note('not json', snap(['a']))).toBe('');
    expect(functionChangesNote('missing.json', 'missing.json', 'en')).toBe('');
  });

  it('shortens long lists with a count', () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((n): [string] => [n]);
    expect(note(snap(['kept']), snap(['kept'], ...many))).toBe(
      '> **Functions changed in this pull request:** new `a`, `b`, `c`, `d`, `e`, 2 more.',
    );
  });

  it('escapes names: no backticks, no line breaks, no mentions', () => {
    const text = note(snap(['kept']), snap(['kept'], ['x`\n@team']));
    expect(text).toBe("> **Functions changed in this pull request:** new `x''@\u200bteam`.");
    expect(text).not.toContain('\n@');
    expect(text.split('\n')).toHaveLength(1);
  });

  it('is translated', () => {
    expect(note(snap(['kept']), snap(['kept'], ['fresh', 1]), 'es')).toBe(
      '> **Funciones que cambian en este pull request:** nuevas `fresh` (1% del límite de la red).',
    );
  });

  describe('in the comment', () => {
    const inputs = (name: string) => ({ 'github-token': 'fake-token', 'baseline-path': 'baseline.json', 'fixture-path': 'fixture.json', 'binary-path': './budget-core' } as Record<string, string>)[name] ?? '';
    const runWith = async (baseline: string, measured: string, exitCode = 0) => {
      fs.writeFileSync('baseline.json', baseline);
      mockGetInput.mockImplementation(inputs);
      mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
        fs.mkdirSync('.budgetgate', { recursive: true });
        fs.writeFileSync(snapshotOf(args), measured);
        return exitCode;
      });
      await run();
      return mockCreateComment.mock.calls[0][0].body as string;
    };

    it('puts the line first and leaves the result alone', async () => {
      const body = await runWith(snap(['kept']), snap(['kept'], ['fresh', 90]));
      expect(body).toContain('> **Functions changed in this pull request:** new `fresh` (90% of the network cap).');
      expect(body.indexOf('Functions changed')).toBeGreaterThan(-1);
      expect(body.indexOf('Functions changed')).toBeLessThan(body.indexOf('Baseline commit'));
      expect(mockSetFailed).not.toHaveBeenCalled();
      expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'false');
    });

    it('does not change a failing result either', async () => {
      const body = await runWith(snap(['kept']), snap(['kept'], ['fresh', 90]), 1);
      expect(body).toContain('new `fresh`');
      expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'true');
    });

    it('is absent when no function was added or removed', async () => {
      expect(await runWith(snap(['kept']), snap(['kept']))).not.toContain('Functions changed');
    });

    it('is absent when the baseline is empty', async () => {
      expect(await runWith(snap(), snap(['kept']))).not.toContain('Functions changed');
    });
  });
});
