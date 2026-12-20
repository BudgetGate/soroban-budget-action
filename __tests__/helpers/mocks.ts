import * as cache from '@actions/cache';
import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as tc from '@actions/tool-cache';

// The shared mocks. setup.ts replaces the modules they come from and resets them before each test.

// The author GitHub reports for comments made with the workflow's token.
export const BOT = { login: 'github-actions[bot]', type: 'Bot' };

export const mockGetInput = core.getInput as jest.Mock;
export const mockSetFailed = core.setFailed as jest.Mock;
export const mockSetOutput = core.setOutput as jest.Mock;
export const mockSummary = { addRaw: jest.fn(), write: jest.fn() };

export const mockExec = exec.exec as jest.Mock;

export const mockDownloadTool = tc.downloadTool as jest.Mock;
export const mockCacheFile = tc.cacheFile as jest.Mock;
export const mockFind = tc.find as jest.Mock;

export const mockRestoreCache = cache.restoreCache as jest.Mock;
export const mockSaveCache = cache.saveCache as jest.Mock;

export const mockCreateComment = jest.fn();
export const mockUpdateComment = jest.fn();
export const mockDeleteComment = jest.fn();
export const mockListComments = jest.fn();
export const mockPaginate = jest.fn();

// placeholderInputs answers every input with the string 'default', as some older tests expect,
// except execute (false), the inputs whose value changes what core is run with (empty), and
// fixture-path, which names the placeholder fixture setup.ts writes: the Action checks that the
// fixture exists before running core (#68). github-token is the test token, so the token sweep in
// setup.ts can see it if it leaks (#70).
const UNSET_INPUTS = new Set(['working-directory', 'comment-id', 'fail-on-cap-warning', 'max-delta-pct', 'cap-warning-pct', 'max-cpu-increase', 'max-read-bytes-increase', 'max-write-bytes-increase', 'max-read-entries-increase', 'max-write-entries-increase']);
export const placeholderInputs = (name: string): string =>
  name === 'execute' ? 'false' : UNSET_INPUTS.has(name) ? '' : name === 'fixture-path' ? 'fixture.json' : name === 'github-token' ? 'fake-token' : 'default';
