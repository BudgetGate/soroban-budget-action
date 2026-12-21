import * as core from '@actions/core';
import * as fs from 'fs';
import * as path from 'path';

// The snapshot outputs (#112), in the order action.yml lists them. The number of functions is
// functions_measured, which run() already sets.
export const SNAPSHOT_OUTPUTS = ['snapshot-path', 'snapshot-commit', 'snapshot-network', 'snapshot-schema-version'] as const;

// snapshotFacts reads what a later step needs to know about a snapshot without opening it. A
// field the file does not have, or a file that is not a snapshot, gives empty strings: core has
// already read it by then, so this never fails the run.
export function snapshotFacts(file: string): Record<(typeof SNAPSHOT_OUTPUTS)[number], string> {
  const facts = { 'snapshot-path': path.resolve(file), 'snapshot-commit': '', 'snapshot-network': '', 'snapshot-schema-version': '' };
  try {
    const data: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return facts;
    const { commit_sha: commit, network, schema_version: version } = data as Record<string, unknown>;
    if (typeof commit === 'string') facts['snapshot-commit'] = commit;
    if (typeof network === 'string') facts['snapshot-network'] = network;
    if (typeof version === 'string') facts['snapshot-schema-version'] = version;
  } catch {
    // Unreadable or not JSON: only the path is known.
  }
  return facts;
}

// setSnapshotOutputs sets the snapshot outputs; with no file (core failed) every one is empty,
// so a later step never picks up a snapshot from an earlier run. Each output is set by name, so
// the action.yml test can match them against the outputs it declares.
export function setSnapshotOutputs(file?: string): void {
  const facts = file ? snapshotFacts(file) : undefined;
  core.setOutput('snapshot-path', facts ? facts['snapshot-path'] : '');
  core.setOutput('snapshot-commit', facts ? facts['snapshot-commit'] : '');
  core.setOutput('snapshot-network', facts ? facts['snapshot-network'] : '');
  core.setOutput('snapshot-schema-version', facts ? facts['snapshot-schema-version'] : '');
}
