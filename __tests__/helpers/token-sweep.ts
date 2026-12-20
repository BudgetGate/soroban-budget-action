import * as cache from '@actions/cache';
import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as github from '@actions/github';
import * as tc from '@actions/tool-cache';

// The token the tests give the Action as github-token.
export const TEST_TOKEN = 'fake-token';

// findTokenLeaks returns where the token appears in what the Action passed to its dependencies
// (#70): every call to the mocked @actions/core (logs, setFailed, outputs, the job summary),
// @actions/exec (core's argv), @actions/tool-cache, @actions/cache, and every function of every
// GitHub client it created (comment bodies, history file content, labels, issues, ...). Strings
// are also checked base64-decoded, since the Contents API takes file content that way.
//
// Two places are allowed and excluded on purpose: github.getOctokit(token), the only way the token
// is meant to reach the GitHub API, and the GH_TOKEN / GITHUB_TOKEN environment of a `gh` call
// (verify-attestation), which passes it to the GitHub CLI without the command line or the log.
// The rest of a `gh` call, its argv included, is still checked.
export function findTokenLeaks(token: string = TEST_TOKEN): string[] {
  const leaks: string[] = [];
  const seen = new WeakSet<object>();
  const check = (where: string, value: unknown): void => {
    if (typeof value === 'string') {
      if (value.includes(token)) leaks.push(`${where}: ${value.slice(0, 200)}`);
      else if (/^[A-Za-z0-9+/=\s]{8,}$/.test(value) && Buffer.from(value, 'base64').toString('utf8').includes(token)) leaks.push(`${where} (base64): ${value.slice(0, 80)}`);
      return;
    }
    if (Buffer.isBuffer(value)) return check(where, value.toString('utf8'));
    if (typeof value !== 'object' || value === null || seen.has(value)) return;
    seen.add(value);
    for (const [key, item] of Object.entries(value)) check(`${where}.${key}`, item);
  };
  const checkMock = (name: string, fn: unknown): void => {
    if (!jest.isMockFunction(fn)) return;
    fn.mock.calls.forEach((args, i) => check(`${name} call ${i + 1}`, args));
  };
  const checkModule = (name: string, module: object): void => {
    for (const [key, fn] of Object.entries(module)) checkMock(`${name}.${key}`, fn);
  };

  checkModule('core', core);
  if (core.summary) checkModule('core.summary', core.summary as unknown as object);
  for (const [key, fn] of Object.entries(exec)) {
    if (!jest.isMockFunction(fn)) continue;
    fn.mock.calls.forEach((args, i) => {
      const [command, argv, options] = args as [unknown, unknown, { env?: Record<string, string> } | undefined];
      if (command === 'gh' && options?.env) {
        const { GH_TOKEN: _gh, GITHUB_TOKEN: _github, ...env } = options.env;
        return check(`exec.${key} call ${i + 1}`, [command, argv, { ...options, env }]);
      }
      check(`exec.${key} call ${i + 1}`, args);
    });
  }
  checkModule('tc', tc);
  checkModule('cache', cache);

  // Every client the Action created, walked for its mock functions. The getOctokit calls
  // themselves, which carry the token, are the allowed exclusion.
  const clients = jest.isMockFunction(github.getOctokit) ? github.getOctokit.mock.results.map((r) => r.value) : [];
  const walked = new WeakSet<object>();
  const walk = (name: string, value: unknown): void => {
    if (jest.isMockFunction(value)) return checkMock(name, value);
    if (typeof value !== 'object' || value === null || walked.has(value)) return;
    walked.add(value);
    for (const [key, item] of Object.entries(value)) walk(`${name}.${key}`, item);
  };
  clients.forEach((client, i) => walk(`octokit[${i}]`, client));
  return leaks;
}
