import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import { AVAILABLE_LANGUAGES, formatMessage, missingTranslations, resolveLanguage } from '../src/i18n';
import { commentHeading, skippedRunComment } from '../src/comment';
import { run } from '../src/run';

jest.mock('@actions/core');
jest.mock('@actions/exec');
jest.mock('@actions/github', () => ({
  context: {
    sha: 'abcdef1234567890',
    eventName: 'pull_request',
    repo: { owner: 'org', repo: 'repo' },
    serverUrl: 'https://github.com',
    runId: 42,
    payload: {
      pull_request: { number: 7 },
    },
  },
  getOctokit: jest.fn(),
}));

describe('i18n language support', () => {
  it('defaults to en and accepts es', () => {
    expect(resolveLanguage('')).toBe('en');
    expect(resolveLanguage('ES')).toBe('es');
    expect(AVAILABLE_LANGUAGES).toEqual(expect.arrayContaining(['en', 'es']));
  });

  it('throws on unknown language and lists available ones', () => {
    expect(() => resolveLanguage('xx')).toThrow(/Available languages: en, es/);
  });

  it('has complete Spanish translations and falls back to English if missing', () => {
    expect(missingTranslations('es')).toEqual([]);
    expect(formatMessage('es', 'ageDays', { n: 3 })).toBe('3 días');
    expect(formatMessage('en', 'ageDay', { n: 1 })).toBe('1 day');
    expect(formatMessage('es', 'overrideBy', { who: 'ana' })).toBe(' por ana');
    expect(formatMessage('es', 'heading')).toContain('Informe de Presupuesto');
    expect(commentHeading(undefined, 'es')).toContain('Informe de Presupuesto');
  });
});

describe('skip input', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (core.summary as any) = {
      addRaw: jest.fn().mockReturnThis(),
      write: jest.fn().mockResolvedValue(undefined),
    };
  });

  it('skips measurement, sets result=skipped, updates existing comment, and never runs core', async () => {
    (core.getInput as jest.Mock).mockImplementation((name: string) => {
      if (name === 'skip') return 'true';
      if (name === 'github-token') return 'tok';
      if (name === 'language') return 'en';
      return '';
    });

    const updateComment = jest.fn().mockResolvedValue({});
    const octokit = {
      paginate: jest.fn().mockResolvedValue([
        {
          id: 99,
          body: '<!-- budgetgate-report -->\n### 📊 Soroban Resource Budget Report\nold',
          user: { login: 'github-actions[bot]', type: 'Bot' },
          created_at: '2026-01-01T00:00:00Z',
        },
      ]),
      rest: {
        users: { getAuthenticated: jest.fn().mockRejectedValue(new Error('bot')) },
        issues: { updateComment },
      },
    };
    (github.getOctokit as jest.Mock).mockReturnValue(octokit);

    await run();

    expect(core.setOutput).toHaveBeenCalledWith('result', 'skipped');
    expect(core.setOutput).toHaveBeenCalledWith('regression_detected', 'false');
    expect(exec.exec).not.toHaveBeenCalled();
    expect(core.summary.addRaw).toHaveBeenCalled();
    expect(updateComment).toHaveBeenCalledWith(
      expect.objectContaining({
        comment_id: 99,
        body: expect.stringContaining('was not measured'),
      }),
    );
  });

  it('renders skippedRunComment in Spanish when language=es', () => {
    const body = skippedRunComment({ commitSha: 'abcdef1234567' }, undefined, 'es');
    expect(body).toContain('Omitido');
    expect(body).toContain('no se midió');
  });
});
