import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import * as path from 'path';
import { measurementScope } from '../src/baseline';
import { Phases } from '../src/phases';
import { INPUT_NAMES, run } from '../src/run';
import { fixtureSnapshot, mockExec, mockGetInput, mockSetFailed, mockSummary, snapshotOf } from './helpers/mocks';

// The log in groups, with a reason for each decision, and nothing secret in it (#148).
describe('log', () => {
  const TOKEN = 'ghs_secretToken123';
  const RPC = 'https://rpc.example/v1?apikey=k3y-not-for-logs';
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': TOKEN, 'rpc-url': RPC, 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  const mocked = (fn: unknown) => fn as jest.Mock;
  const groups = () => mocked(core.startGroup).mock.calls.map(([name]) => name);
  // Every line the Action wrote through the toolkit, in order.
  const lines = () => (['info', 'debug', 'warning', 'notice', 'error', 'startGroup', 'setFailed'] as const)
    .flatMap((fn) => mocked(core[fn]).mock.calls.map((args, i) => ({ fn, text: String(args[0]), order: mocked(core[fn]).mock.invocationCallOrder[i] })))
    .sort((a, b) => a.order - b.order);
  const lastEndGroup = () => Math.max(0, ...mocked(core.endGroup).mock.invocationCallOrder);

  beforeEach(() => {
    mockGetInput.mockImplementation(inputs());
  });

  it('groups a pull request run into download, baseline, measurement and report, and ends with the result outside them', async () => {
    mockExec.mockResolvedValue(0);

    await run();

    expect(groups()).toEqual(['Download core', 'Baseline', 'Measurement', 'Report']);
    expect(mocked(core.endGroup)).toHaveBeenCalledTimes(4);
    const last = lines().at(-1);
    expect(last).toEqual(expect.objectContaining({ fn: 'info', text: 'Budget Gate: Passing: no regression against the baseline.' }));
    expect(last!.order).toBeGreaterThan(lastEndGroup());
  });

  it('adds a saving group on a default-branch push, with the reason it saves', async () => {
    Object.defineProperty(github, 'context', { value: { ...github.context, payload: { repository: { default_branch: 'main' } }, eventName: 'push', ref: 'refs/heads/main' }, writable: true });
    // A snapshot the #199 check accepts, at the path core is told to write.
    mockExec.mockImplementation(async (_cmd: string, args: string[]) => {
      fs.writeFileSync(snapshotOf(args), '{"schema_version":"2.0","functions":[{"name":"f","cpu_instructions":1}]}');
      return 0;
    });

    await run();

    expect(groups()).toEqual(['Download core', 'Baseline', 'Measurement', 'Report', 'Saving']);
    expect(core.info).toHaveBeenCalledWith(`Saving ${fixtureSnapshot()} as the baseline, because event push on main is in save-on and baseline-branches.`);
    expect(core.debug).toHaveBeenCalledWith('event push on refs/heads/main at headsha, previous commit (unknown)');
  });

  it('gives a reason for each decision in plain words', async () => {
    mockExec.mockResolvedValue(0);

    await run();

    const info = mocked(core.info).mock.calls.map(([t]) => t);
    expect(info).toContain('Using ./budget-core from binary-path.');
    expect(info).toContain('Looking for a cached baseline, because baseline.json is not a file.');
    expect(info).toContain('Baseline: none, at .budgetgate/baseline.json.');
    expect(info).toContain('Core exited with 0.');
  });

  it('writes the event, the cache keys tried and how each input was read to the debug log', async () => {
    mockExec.mockResolvedValue(0);

    await run();

    const debug = mocked(core.debug).mock.calls.map(([t]) => t);
    expect(debug).toContain('event (none) on refs/pull/123/merge at headsha, pull request #123 with base basesha');
    const prefix = `budgetgate-baseline-${measurementScope('fixture.json', '')}-`;
    expect(debug).toContain(`cache restore: key ${prefix}basesha, else the newest key starting with ${prefix}, at .budgetgate/baseline.json`);
    expect(debug).toContain('cache restore result: no entry');
    expect(debug).toContain('input fixture-path: "fixture.json"');
    expect(debug).toContain('input baseline-path: (empty)');
    expect(debug).toContain('input github-token: (set, not shown)');
    expect(debug).toContain('input rpc-url: (set, not shown)');
  });

  it.each([
    ['a pass', 0],
    ['a regression', 1],
    ['a core error', 2],
  ])('never writes the token or the RPC URL, even in debug output, on %s', async (_label, exitCode) => {
    mockExec.mockImplementation(async (_cmd, _args, options) => {
      options?.listeners?.stderr?.(Buffer.from('rpc error'));
      return exitCode;
    });

    await run();

    const all = lines().map((l) => l.text).join('\n');
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(RPC);
    expect(all).not.toContain('k3y-not-for-logs');
    expect(core.setSecret).toHaveBeenCalledWith(RPC);
  });

  it('closes the groups before failing when core fails', async () => {
    mockExec.mockResolvedValue(2);

    await run();

    expect(mocked(core.endGroup)).toHaveBeenCalledTimes(mocked(core.startGroup).mock.calls.length);
    expect(mockSetFailed.mock.invocationCallOrder[0]).toBeGreaterThan(lastEndGroup());
  });

  it('closes the open group when the step fails in the middle of a phase', async () => {
    mockExec.mockRejectedValue(new Error('spawn ./budget-core ENOENT'));

    await run();

    expect(groups()).toEqual(['Download core', 'Baseline', 'Measurement']);
    expect(mocked(core.endGroup)).toHaveBeenCalledTimes(3);
    expect(mockSetFailed).toHaveBeenCalledWith('spawn ./budget-core ENOENT');
    expect(mockSetFailed.mock.invocationCallOrder[0]).toBeGreaterThan(lastEndGroup());
  });

  it('adds the time of each phase to the job summary', async () => {
    mockExec.mockResolvedValue(0);

    await run();

    const summary = mockSummary.addRaw.mock.calls.map(([t]) => t).join('');
    expect(summary).toMatch(/<summary>Time per phase<\/summary>\n\n\| Phase \| Time \|\n\|---\|---:\|\n\| Download core \| \d+\.\d s \|\n\| Baseline \| \d+\.\d s \|\n\| Measurement \| \d+\.\d s \|\n\| Report \| \d+\.\d s \|/);
  });

  it('Phases times each phase and ends at most once', () => {
    let t = 0;
    const phases = new Phases(() => t);
    phases.start('A');
    t = 1500;
    phases.start('B');
    t = 1750;
    phases.end();
    phases.end();
    expect(mocked(core.endGroup)).toHaveBeenCalledTimes(2);
    expect(phases.table()).toContain('| A | 1.5 s |\n| B | 0.3 s |');
    expect(new Phases().table()).toBe('');
  });

  it('writes every input action.yml declares, and no other, to the debug log', () => {
    const yml = fs.readFileSync(path.join(__dirname, '..', 'action.yml'), 'utf8');
    const declared = (yml.split(/\noutputs:/)[0].split(/\ninputs:/)[1].match(/^  [a-z0-9-]+:/gm) ?? []).map((l) => l.trim().slice(0, -1));
    expect([...INPUT_NAMES].sort()).toEqual(declared.sort());
  });
});
