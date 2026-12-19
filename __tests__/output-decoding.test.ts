import * as core from '@actions/core';
import { run } from '../src/run';
import { mockCreateComment, mockExec, mockGetInput, mockSetFailed } from './helpers/mocks';

// Core's stdout and stderr arrive in chunks that can end inside a multi-byte character (#63).
describe('decoding core output', () => {
  const inputs = (name: string) => ({ 'github-token': 'fake-token', 'new-path': 'new.json', 'binary-path': './budget-core' } as Record<string, string>)[name] ?? '';
  const REPORT = 'f 🆕 NEW ❌ REGRESSION';
  const bytes = Buffer.from(REPORT);
  // Every offset inside 🆕 (4 bytes, after "f ") and ❌ (3 bytes, after "f 🆕 NEW ").
  const newStart = Buffer.byteLength('f ');
  const crossStart = Buffer.byteLength('f 🆕 NEW ');
  const offsets = [1, 2, 3].map((i) => newStart + i).concat([1, 2].map((i) => crossStart + i));

  beforeEach(() => {
    mockGetInput.mockImplementation(inputs);
  });

  it.each(offsets)('keeps the emoji in the comment when stdout is split at byte %i', async (at) => {
    mockExec.mockImplementation(async (_cmd, _args, options) => {
      options.listeners.stdout(bytes.subarray(0, at));
      options.listeners.stdout(bytes.subarray(at));
      return 0;
    });

    await run();

    const body: string = mockCreateComment.mock.calls[0][0].body;
    expect(body).toContain(REPORT);
    expect(body).not.toContain('\uFFFD');
  });

  it.each(offsets)('keeps the emoji in the failure message when stderr is split at byte %i', async (at) => {
    mockExec.mockImplementation(async (_cmd, _args, options) => {
      options.listeners.stderr(bytes.subarray(0, at));
      options.listeners.stderr(bytes.subarray(at));
      return 2;
    });

    await run();

    const message: string = mockSetFailed.mock.calls[0][0];
    expect(message).toContain(REPORT);
    expect(message).not.toContain('\uFFFD');
    // stderr only reaches the failure message, never the comment.
    expect(mockCreateComment.mock.calls[0][0].body).not.toContain(REPORT);
  });

  it('still replaces bytes that are not valid UTF-8, as a single toString() would', async () => {
    const invalid = Buffer.from([0x61, 0xff, 0x62]);
    mockExec.mockImplementation(async (_cmd, _args, options) => {
      options.listeners.stdout(invalid);
      return 0;
    });

    await run();

    expect(mockCreateComment.mock.calls[0][0].body).toContain(invalid.toString());
  });

  it('flushes a character core never finished', async () => {
    mockExec.mockImplementation(async (_cmd, _args, options) => {
      options.listeners.stdout(Buffer.concat([Buffer.from('ok '), bytes.subarray(newStart, newStart + 2)]));
      return 0;
    });

    await run();

    expect(mockCreateComment.mock.calls[0][0].body).toContain('ok \uFFFD');
    expect(core.setFailed).not.toHaveBeenCalled();
  });
});
