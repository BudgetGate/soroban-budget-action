import * as core from '@actions/core';
import * as github from '@actions/github';
import { trackedPath } from './committed-files';

// A committed fixture calls contracts at fixed addresses, deployed from older code. When a pull
// request changes Rust files but not the fixture, the report would show no change for code that was
// never measured (#213). This only adds a note; the result is still decided by core's exit code.

export const MEASURE_EACH_COMMIT_URL = 'https://github.com/BudgetGate/soroban-budget-action#measure-each-commits-contract-code';

interface ChangedFile {
  filename: string;
  previous_filename?: string;
}

// staleFixtureNote returns the note, or '' when it does not apply: not a pull request, no
// fixture-path, a fixture that git does not track (written during the job), no Rust file changed,
// or the fixture changed too. A failure to list the changed files is logged and gives no note.
export async function staleFixtureNote(token: string, fixturePath: string): Promise<string> {
  const pr = github.context.payload.pull_request;
  if (!pr || !fixturePath || !token) return '';
  const tracked = await trackedPath(fixturePath);
  if (!tracked) return '';
  let files: ChangedFile[];
  try {
    const octokit = github.getOctokit(token);
    files = (await octokit.paginate(octokit.rest.pulls.listFiles, { ...github.context.repo, pull_number: pr.number, per_page: 100 })) as ChangedFile[];
  } catch (e) {
    core.info(`Could not list the files this pull request changes, so the check for a stale fixture is skipped: ${e}`);
    return '';
  }
  const names = files.flatMap((f) => [f.filename, f.previous_filename].filter((n): n is string => Boolean(n)));
  const rust = names.filter((n) => n.endsWith('.rs'));
  if (rust.length === 0 || names.includes(tracked)) return '';
  core.info(`This pull request changes ${rust.length} Rust file(s) but not the committed fixture ${tracked}.`);
  return `> **The new code was probably not measured:** this pull request changes Rust files, but the fixture \`${tracked}\` is committed and unchanged. It still calls the contracts it names, which were deployed from earlier code, so a change to the code does not show here. To measure each commit's own code, build and deploy the contracts in the workflow and write the fixture there: see [Measure each commit's contract code](${MEASURE_EACH_COMMIT_URL}). Set \`stale-fixture-note: false\` to hide this note.`;
}
