// This file imports nothing, so .github/scripts/core_contract.mjs can load it and check every flag
// below against a real core release.

// The threshold inputs (#62). Each is passed to core as the flag of the same name, with the value as
// given, when the input is set; an empty input passes nothing, so core's own defaults apply. Core
// validates the values: a bad one makes it exit 2, which the Action reports as a failed run.
export const THRESHOLD_INPUTS = [
  'max-delta-pct',
  'cap-warning-pct',
  'max-cpu-increase',
  'max-read-bytes-increase',
  'max-write-bytes-increase',
  'max-read-entries-increase',
  'max-write-entries-increase',
] as const;

export interface CoreRun {
  baselinePath: string;
  // The snapshot core compares against the baseline: written by a fixture run, read otherwise.
  snapshotPath: string;
  fixturePath: string;
  rpcUrl: string;
  commitSha: string;
  execute: boolean;
  // Threshold inputs that were set, as [input name, value], in THRESHOLD_INPUTS order.
  thresholds?: Array<[string, string]>;
  // --fail-on-cap-warning, passed only when true.
  failOnCapWarning?: boolean;
}

// coreArgs builds core's command line.
export function coreArgs(run: CoreRun): string[] {
  const args = ['--baseline', run.baselinePath];
  if (!run.fixturePath) {
    args.push('--new', run.snapshotPath);
    return [...args, ...thresholdArgs(run)];
  }
  args.push('--fixture', run.fixturePath);
  if (run.rpcUrl) {
    args.push('--rpc-url', run.rpcUrl);
  }
  // The commit is recorded in the snapshot, so the history shows which commit each measurement is from.
  args.push('--output-json', run.snapshotPath, '--commit-sha', run.commitSha);
  // Core signs with the key in BUDGET_GATE_SECRET_KEY, which it inherits from this step's
  // environment; it is never put on the command line, which the runner logs.
  if (run.execute) {
    args.push('--execute');
  }
  return [...args, ...thresholdArgs(run)];
}

// thresholdArgs returns the threshold flags, the same in both modes.
function thresholdArgs(run: CoreRun): string[] {
  const args: string[] = [];
  for (const [name, value] of run.thresholds ?? []) {
    args.push(`--${name}`, value);
  }
  if (run.failOnCapWarning) {
    args.push('--fail-on-cap-warning');
  }
  return args;
}
