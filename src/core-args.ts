// This file imports nothing, so .github/scripts/core_contract.mjs can load it and check every flag
// below against a real core release.

export interface CoreRun {
  baselinePath: string;
  // The snapshot core compares against the baseline: written by a fixture run, read otherwise.
  snapshotPath: string;
  fixturePath: string;
  rpcUrl: string;
  commitSha: string;
  execute: boolean;
}

// coreArgs builds core's command line.
export function coreArgs(run: CoreRun): string[] {
  const args = ['--baseline', run.baselinePath];
  if (!run.fixturePath) {
    args.push('--new', run.snapshotPath);
    return args;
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
  return args;
}
