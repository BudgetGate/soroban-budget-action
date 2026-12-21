import * as fs from 'fs';
import { parseExecute, run } from '../src/run';
import { mockGetInput, mockSetFailed, mockSetOutput, mockExec, mockCreateComment, fixtureSnapshot } from './helpers/mocks';

describe('soroban-budget-action', () => {
  describe('execute', () => {
    const inputs = (overrides: Record<string, string> = {}) => (name: string) =>
      ({ 'github-token': 'fake-token', 'baseline-path': 'base.json', 'fixture-path': 'fixture.json', 'binary-path': './budget-core', execute: 'true', ...overrides } as Record<string, string>)[name] ?? '';
    const coreCalls = () => mockExec.mock.calls.filter(([cmd]) => cmd === './budget-core');

    beforeEach(() => {
      fs.writeFileSync('base.json', '{"schema_version":"2.0","functions":[]}');
    });

    it('passes --execute to core after the fixture arguments', async () => {
      mockGetInput.mockImplementation(inputs());
      mockExec.mockResolvedValue(0);

      await run();

      expect(mockExec).toHaveBeenCalledWith(
        './budget-core',
        ['--baseline', 'base.json', '--fixture', 'fixture.json', '--output-json', fixtureSnapshot(), '--commit-sha', 'headsha', '--execute'],
        expect.any(Object)
      );
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it.each(['false', '', 'FALSE'])('does not pass --execute when execute is %j', async (value) => {
      mockGetInput.mockImplementation(inputs({ execute: value }));
      mockExec.mockResolvedValue(0);

      await run();

      expect(coreCalls()[0][1]).not.toContain('--execute');
    });

    it('fails without running core when execute is set without fixture-path', async () => {
      mockGetInput.mockImplementation(inputs({ 'fixture-path': '', 'new-path': 'new.json' }));

      await run();

      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('execute needs fixture-path'));
      expect(coreCalls()).toHaveLength(0);
    });

    it('fails on a value that is not true or false, so a typo cannot turn the check off', async () => {
      mockGetInput.mockImplementation(inputs({ execute: 'yes' }));

      await run();

      expect(mockSetFailed).toHaveBeenCalledWith('execute must be true or false, not "yes"');
      expect(coreCalls()).toHaveLength(0);
    });

    it('names a failed check, not only a regression, when core exits 1', async () => {
      mockGetInput.mockImplementation(inputs());
      mockExec.mockImplementation(async (_cmd, _args, options) => {
        options?.listeners?.stdout?.(Buffer.from('| transfer | ❌ FAILED: Trapped |'));
        return 1;
      });

      await run();

      const body = mockCreateComment.mock.calls[0][0].body;
      expect(body).toContain('**❌ Budget Gate: Check failed**: a function costs more than the baseline allows, or a call failed when executed on the network.');
      expect(body).toContain('| transfer | ❌ FAILED: Trapped |');
      expect(mockSetOutput).toHaveBeenCalledWith('regression_detected', 'true');
      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('Budget Gate: Check failed: a function costs more than the baseline allows, or a call failed when executed on the network.'));
    });

    it('keeps the regression wording when execute is off', async () => {
      mockGetInput.mockImplementation(inputs({ execute: 'false' }));
      mockExec.mockResolvedValue(1);

      await run();

      expect(mockCreateComment.mock.calls[0][0].body).toContain('**❌ Budget Gate: Regression detected**');
    });
  });

  describe('parseExecute', () => {
    it.each([
      ['true', true], ['TRUE', true], [' true ', true], ['false', false], ['', false],
    ])('reads %j as %s', (value, want) => {
      expect(parseExecute(value)).toBe(want);
    });

    it('rejects anything else', () => {
      expect(() => parseExecute('1')).toThrow('execute must be true or false');
    });
  });
});
