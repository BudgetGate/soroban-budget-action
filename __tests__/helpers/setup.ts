// Jest runs this file before every test file (setupFilesAfterEnv in jest.config.js).
import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findTokenLeaks } from './token-sweep';
import { mockCreateComment, mockDeleteComment, mockListComments, mockPaginate, mockRestoreCache, mockSaveCache, mockSummary, mockUpdateComment } from './mocks';

jest.mock('@actions/cache');
jest.mock('@actions/core');
// A factory, not an automock: automocking loads the real module, and @actions/github 8 pulls in ESM-only @octokit packages that Jest does not transform.
jest.mock('@actions/github', () => ({ __esModule: true, getOctokit: jest.fn(), context: {} }));
jest.mock('@actions/exec');
jest.mock('@actions/tool-cache');
// Only platform and arch are replaced, so tests can pick the runner the Action sees.
jest.mock('os', () => ({ ...jest.requireActual('os'), platform: jest.fn(), arch: jest.fn() }));

let originalCwd: string;

beforeEach(() => {
  // With annotations on, a failing run sets process.exitCode itself (#114); it must not end Jest's
  // own process with a failure.
  process.exitCode = undefined;
  // Reset, not clear: clearing keeps the return values an earlier test set.
  jest.resetAllMocks();

  // Each test runs in its own empty directory: the Action reads and writes baseline files.
  originalCwd = process.cwd();
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'budgetgate-action-')));
  // The Action checks that the fixture or snapshot it is given exists before running core (#68).
  // Core is mocked, so these only need to exist; a test that is about them writes its own.
  fs.writeFileSync('fixture.json', '{"calls":[]}');
  fs.writeFileSync('new.json', '{"schema_version":"2.0","functions":[]}');

  // No cached baseline unless a test says otherwise.
  mockRestoreCache.mockResolvedValue(undefined);
  mockSaveCache.mockResolvedValue(1);

  // git ls-files: nothing is committed unless a test says otherwise.
  (exec.getExecOutput as jest.Mock).mockResolvedValue({ exitCode: 1, stdout: '', stderr: '' });

  mockSummary.addRaw.mockReturnThis();
  mockSummary.write.mockResolvedValue(undefined);
  Object.defineProperty(core, 'summary', { value: mockSummary, writable: true });

  // No earlier comments unless a test says otherwise.
  mockPaginate.mockResolvedValue([]);
  (github.getOctokit as jest.Mock).mockReturnValue({
    paginate: mockPaginate,
    rest: {
      issues: {
        createComment: mockCreateComment,
        updateComment: mockUpdateComment,
        deleteComment: mockDeleteComment,
        listComments: mockListComments,
      },
    },
  });

  Object.defineProperty(github, 'context', {
    value: {
      payload: {
        pull_request: {
          number: 123,
          base: { sha: 'basesha' },
        },
      },
      repo: {
        owner: 'test-owner',
        repo: 'test-repo',
      },
      sha: 'headsha',
      ref: 'refs/pull/123/merge',
      serverUrl: 'https://github.com',
      runId: 987,
    },
    writable: true,
  });
});

afterEach(() => {
  process.chdir(originalCwd);
  // No test may let the token reach a log, an output, core's argv, a comment or a file (#70).
  // Thrown rather than expect()ed: afterEach is not a test block (jest/no-standalone-expect), and a
  // throw here still fails the test that leaked.
  const leaks = findTokenLeaks();
  if (leaks.length > 0) throw new Error(`The token leaked (#70):\n${leaks.join('\n')}`);
});
