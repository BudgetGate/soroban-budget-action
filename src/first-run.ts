import * as core from '@actions/core';
import * as github from '@actions/github';
import * as fs from 'fs';
import * as path from 'path';

// What the first-run report (#200) needs to know besides "no baseline was found". Each fact is
// undefined when it cannot be found out, and the report then says less instead of guessing.
export interface FirstRunFacts {
  // True when a run of this workflow on the default branch already succeeded, so a baseline was
  // saved before and has since been lost.
  earlierRun: boolean | undefined;
  // Whether the workflow file has a push trigger at all.
  pushTrigger: boolean | undefined;
}

// workflowFile is the running workflow's path in the repository, from GITHUB_WORKFLOW_REF
// ("owner/repo/.github/workflows/ci.yml@refs/pull/1/merge").
function workflowFile(): string | undefined {
  return /^[^/]+\/[^/]+\/(.+?)@/.exec(process.env.GITHUB_WORKFLOW_REF || '')?.[1];
}

// hasPushTrigger looks for `push` under `on:` without a YAML parser: the inline forms
// (`on: push`, `on: [push, pull_request]`) and a `push:` key. Comments are ignored. It only has to
// be right when it says false, so a workflow it cannot read is left undefined by the caller.
export function hasPushTrigger(workflow: string): boolean {
  const text = workflow.replace(/(^|\s)#.*$/gm, '');
  return /^\s*on\s*:\s*(\[[^\]]*)?\bpush\b/m.test(text) || /^\s+push\s*:/m.test(text);
}

async function earlierDefaultBranchRun(token: string, file: string, branch: string): Promise<boolean | undefined> {
  try {
    const octokit = github.getOctokit(token);
    const res = await octokit.rest.actions?.listWorkflowRuns({
      ...github.context.repo,
      workflow_id: path.basename(file),
      branch,
      event: 'push',
      status: 'success',
      per_page: 1,
    });
    return res ? res.data.total_count > 0 : undefined;
  } catch (e) {
    // Listing runs needs `actions: read`, which a workflow with its own permissions block lacks.
    core.debug(`Could not list earlier runs of ${file}: ${e}`);
    return undefined;
  }
}

export async function firstRunFacts(token: string, branch: string): Promise<FirstRunFacts> {
  const file = workflowFile();
  if (!file) return { earlierRun: undefined, pushTrigger: undefined };
  let pushTrigger: boolean | undefined;
  try {
    const root = path.resolve(process.env.GITHUB_WORKSPACE || process.cwd());
    pushTrigger = hasPushTrigger(fs.readFileSync(path.join(root, file), 'utf8'));
  } catch {
    // Not checked out, or a reusable workflow: say nothing about the trigger.
  }
  return { earlierRun: token ? await earlierDefaultBranchRun(token, file, branch) : undefined, pushTrigger };
}
