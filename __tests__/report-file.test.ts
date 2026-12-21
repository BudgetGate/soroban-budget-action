import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { reportDir, reportFileName, reportFileText } from '../src/report-file';
import { run } from '../src/run';
import { mockExec, mockGetInput, mockSetFailed, mockSetOutput, mockSummary } from './helpers/mocks';

// The report as a file, through the report-path output (#111).
describe('report-path', () => {
  const env = { ...process.env };
  let temp: string;
  const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
    ({ 'github-token': 'fake-token', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', ...overrides } as Record<string, string>)[name] ?? '';
  const reportPath = () => mockSetOutput.mock.calls.filter(([n]) => n === 'report-path').map(([, v]) => v as string).at(-1);
  // The report, not the time-per-phase table (#148) that the summary gets after it.
  const summaryText = () => mockSummary.addRaw.mock.calls.map(([t]) => t as string).filter((t) => !t.includes('<summary>Time per phase</summary>')).at(-1)!;

  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'budgetgate-runner-temp-'));
    process.env.RUNNER_TEMP = temp;
    process.env.GITHUB_WORKSPACE = process.cwd();
    process.env.GITHUB_JOB = 'budget';
    process.env.GITHUB_ACTION = '__BudgetGate_soroban-budget-action';
    process.env.GITHUB_RUN_ATTEMPT = '1';
  });
  afterEach(() => {
    process.env = { ...env };
  });

  it.each([0, 1])('writes the same Markdown as the job summary when core exits %i', async (exitCode) => {
    mockGetInput.mockImplementation(inputs({ 'fail-on-regression': 'false' }));
    mockExec.mockResolvedValue(exitCode);

    await run();

    const file = reportPath()!;
    expect(path.dirname(file)).toBe(path.resolve(temp));
    expect(fs.readFileSync(file, 'utf8')).toBe(`${summaryText().replace(/\n+$/, '')}\n`);
  });

  it('holds the failed-run note and never core stderr on a core failure', async () => {
    mockGetInput.mockImplementation(inputs({ 'rpc-url': 'https://secret-key@rpc.example' }));
    mockExec.mockImplementation(async (_bin: string, _args: string[], options: { listeners?: { stderr?: (b: Buffer) => void } }) => {
      options.listeners?.stderr?.(Buffer.from('error: could not reach https://secret-key@rpc.example'));
      return 2;
    });

    await run();

    expect(mockSetFailed).toHaveBeenCalled();
    const text = fs.readFileSync(reportPath()!, 'utf8');
    expect(text).toContain('**The latest run failed:** soroban-budget-core exited with code 2');
    expect(text).not.toContain('secret-key');
  });

  it('gives a second step in the same job its own file', () => {
    const first = reportFileName();
    process.env.GITHUB_ACTION = '__BudgetGate_soroban-budget-action_2';
    expect(reportFileName()).not.toBe(first);
    expect(first).toBe('budgetgate-report-budget-BudgetGate_soroban-budget-action-1.md');
  });

  it('names files safely whatever the environment holds', () => {
    process.env.GITHUB_JOB = '../../etc';
    process.env.GITHUB_ACTION = 'a/b\\c';
    delete process.env.GITHUB_RUN_ATTEMPT;
    expect(reportFileName()).toBe('budgetgate-report-etc-a_b_c-1.md');
  });

  it('writes UTF-8 with \\n line endings and exactly one newline at the end', () => {
    expect(reportFileText('a\r\nb ✅\r\n\r\n')).toBe('a\nb ✅\n');
    expect(reportFileText('a')).toBe('a\n');
  });

  it('uses report-dir when it is outside the checkout', async () => {
    const dir = path.join(temp, 'reports', 'nested');
    mockGetInput.mockImplementation(inputs({ 'report-dir': dir }));
    mockExec.mockResolvedValue(0);

    await run();

    expect(reportPath()).toBe(path.join(dir, reportFileName()));
    expect(fs.existsSync(reportPath()!)).toBe(true);
  });

  it.each(['.', 'reports', './out/../reports'])('refuses report-dir %j inside the checkout before running core', async (dir) => {
    mockGetInput.mockImplementation(inputs({ 'report-dir': dir }));

    await run();

    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('is inside the checkout'));
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('resolves a relative report-dir from the checkout, so ../reports is allowed', () => {
    expect(reportDir('../reports')).toBe(path.resolve(process.cwd(), '..', 'reports'));
    expect(reportDir('')).toBe(path.resolve(temp));
  });

  it('warns and leaves report-path empty when the file cannot be written', async () => {
    const blocker = path.join(temp, 'file');
    fs.writeFileSync(blocker, '');
    mockGetInput.mockImplementation(inputs({ 'report-dir': path.join(blocker, 'sub') }));
    mockExec.mockResolvedValue(0);

    await run();

    expect(reportPath()).toBe('');
    expect(mockSetFailed).not.toHaveBeenCalled();
  });
});
