import * as core from '@actions/core';

// Phases groups the log by what the run is doing (#148): one collapsible group per phase, ended
// before the next starts or when the run stops, and the time each took for the job summary.
// The Actions log does not nest groups, so only one is open at a time.
export class Phases {
  private current?: { name: string; started: number };
  private readonly timings: Array<[string, number]> = [];

  constructor(private readonly now: () => number = Date.now) {}

  start(name: string): void {
    this.end();
    core.startGroup(name);
    this.current = { name, started: this.now() };
  }

  // end closes the open group, if any; calling it again does nothing, so every way out of the run
  // can call it.
  end(): void {
    if (!this.current) return;
    core.endGroup();
    this.timings.push([this.current.name, this.now() - this.current.started]);
    this.current = undefined;
  }

  // table is the job summary's timing table: every phase that ran, in order.
  table(): string {
    if (!this.timings.length) return '';
    const rows = this.timings.map(([name, ms]) => `| ${name} | ${(ms / 1000).toFixed(1)} s |`).join('\n');
    return `\n\n<details><summary>Time per phase</summary>\n\n| Phase | Time |\n|---|---:|\n${rows}\n\n</details>\n`;
  }
}

// Inputs whose values are never written to the log, even with debugging on: the token, and the
// RPC URL, which often carries a provider key.
const HIDDEN_INPUTS = new Set(['github-token', 'rpc-url']);

// debugInputs writes how each input was read, for a maintainer answering a bug report.
export function debugInputs(names: readonly string[]): void {
  for (const name of names) {
    const value = core.getInput(name);
    const shown = value === '' ? '(empty)' : HIDDEN_INPUTS.has(name) ? '(set, not shown)' : JSON.stringify(value);
    core.debug(`input ${name}: ${shown}`);
  }
}
