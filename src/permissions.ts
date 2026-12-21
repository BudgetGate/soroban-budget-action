import * as core from '@actions/core';
import * as github from '@actions/github';

// Which token permission each feature needs (#123). The README table is checked against this list
// by a test, so the two stay in step.
export interface PermissionNeed {
  feature: string;
  permission: string;
}

export const PERMISSIONS = {
  baseline: { feature: 'Reading the baseline and comment-*-file from the base commit', permission: 'contents: read' },
  comment: { feature: 'The pull request comment (`comment` other than `never`)', permission: 'pull-requests: write' },
  label: { feature: '`regression-label`', permission: 'pull-requests: write' },
  check: { feature: '`check-name`', permission: 'checks: write' },
  issue: { feature: '`issue-on-regression`', permission: 'issues: write' },
  history: { feature: '`history-branch`', permission: 'contents: write' },
  cache: { feature: '`baseline-cache-keep`', permission: 'actions: write' },
  status: { feature: '`status-context`', permission: 'statuses: write' },
} as const satisfies Record<string, PermissionNeed>;

export type Feature = keyof typeof PERMISSIONS;

// scopeOf splits "pull-requests: write" into its scope and level.
function scopeOf(permission: string): [string, string] {
  const at = permission.indexOf(': ');
  return [permission.slice(0, at), permission.slice(at + 2)];
}

// requiredPermissions turns the features that are on into one permissions: block, with write
// winning over read for the same scope.
export function requiredPermissions(features: Feature[]): string[] {
  const scopes = new Map<string, string>();
  for (const f of features) {
    const [scope, level] = scopeOf(PERMISSIONS[f].permission);
    if (scopes.get(scope) !== 'write') scopes.set(scope, level);
  }
  return [...scopes].sort(([a], [b]) => a.localeCompare(b)).map(([scope, level]) => `${scope}: ${level}`);
}

export function permissionsBlock(features: Feature[]): string {
  return ['permissions:', ...requiredPermissions(features).map((p) => `  ${p}`)].join('\n');
}

// forkPullRequest returns the fork's name when this run is a pull_request from another repository.
// GitHub gives such runs a read-only token, so writes are skipped instead of tried.
// pull_request_target runs in the base repository with its token, so it is not treated as a fork.
export function forkPullRequest(): string | undefined {
  if (github.context.eventName === 'pull_request_target') return undefined;
  const pr = github.context.payload.pull_request;
  if (!pr) return undefined;
  const head: string | undefined = pr.head?.repo?.full_name;
  const base: string | undefined = pr.base?.repo?.full_name ?? github.context.payload.repository?.full_name;
  if (pr.head && pr.head.repo === null) return 'a deleted fork';
  return head && base && head !== base ? head : undefined;
}

// dependabotRun is true for a run on a pull request that Dependabot opened. GitHub treats such runs
// like forks: the token is read-only and no Actions secrets are available unless the workflow
// asks (a permissions: block raises the token; secrets must be Dependabot secrets). Other bots,
// such as Renovate, get no special treatment from GitHub, so they are not detected here.
export function dependabotRun(): boolean {
  const pr = github.context.payload?.pull_request;
  return pr?.user?.login === 'dependabot[bot]' || github.context.actor === 'dependabot[bot]';
}

export const DEPENDABOT_NOTE =
  'This run belongs to a Dependabot pull request. GitHub gives Dependabot runs a read-only token and no Actions secrets by default. The permissions: block above raises the token for these runs too; secrets they need must be stored as Dependabot secrets (Settings → Secrets and variables → Dependabot). Measuring does not need a secret: without BUDGET_GATE_SECRET_KEY the example workflow uses a throwaway key.';

function isForbidden(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { status?: unknown }).status === 403;
}

// A personal access token (classic or fine-grained, or an OAuth token), as opposed to the workflow's
// own GITHUB_TOKEN or another app installation token (ghs_).
function isPersonalToken(token: string): boolean {
  return /^(ghp_|github_pat_|gho_|ghu_)/.test(token);
}

const FINE_GRAINED: Record<string, string> = {
  'contents': 'Contents',
  'pull-requests': 'Pull requests',
  'checks': 'Checks',
  'issues': 'Issues',
  'actions': 'Actions',
  'statuses': 'Commit statuses',
};

// permissionMessage explains a failed write. A 403 says exactly which permission is missing, for
// the workflow token or for a token given through github-token, and lists every permission the
// features that are on need, so one change fixes them all. Other errors keep their own message.
export function permissionMessage(e: unknown, what: string, feature: Feature, token: string, features: Feature[]): string {
  if (!isForbidden(e)) {
    return `Could not ${what}: ${e}`;
  }
  const need = PERMISSIONS[feature].permission;
  const [scope, level] = scopeOf(need);
  if (isPersonalToken(token)) {
    return `Could not ${what}: the token given through github-token is not allowed to (${e}). A fine-grained token needs "${FINE_GRAINED[scope] ?? scope}: ${level === 'write' ? 'Read and write' : 'Read-only'}" on this repository; a classic token needs the repo scope. The report is in the job summary.`;
  }
  return `Could not ${what}: the workflow token has no \`${need}\` permission (${e}). Add this to the workflow or the job; it lists every permission the features that are on need:\n\n${permissionsBlock(features)}\n\nIf the workflow already has it, the token is read-only by a repository or organisation setting: Settings → Actions → General → Workflow permissions (an organisation can force read-only for all its repositories). The report is in the job summary.${dependabotRun() ? `\n\n${DEPENDABOT_NOTE}` : ''}`;
}

// warnPermission writes permissionMessage as a warning: none of these fail the step.
export function warnPermission(e: unknown, what: string, feature: Feature, token: string, features: Feature[]): void {
  core.warning(permissionMessage(e, what, feature, token, features));
}
