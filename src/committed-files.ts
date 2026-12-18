import * as exec from '@actions/exec';
import * as github from '@actions/github';
import { isNotFound } from './errors';

// trackedPath returns the repository-relative path of a file committed in the checkout, or
// undefined when git does not track it (a file an earlier step wrote) or there is no checkout.
export async function trackedPath(file: string): Promise<string | undefined> {
  try {
    const { exitCode, stdout } = await exec.getExecOutput('git', ['ls-files', '--error-unmatch', '--full-name', '--', file], { ignoreReturnCode: true, silent: true });
    return exitCode === 0 ? stdout.trim().split('\n')[0] : undefined;
  } catch {
    return undefined;
  }
}

// fileAtCommit returns a file's contents at a commit, or undefined when it does not exist there.
export async function fileAtCommit(token: string, filePath: string, ref: string): Promise<string | undefined> {
  const octokit = github.getOctokit(token);
  try {
    const response = await octokit.rest.repos.getContent({ ...github.context.repo, path: filePath, ref, mediaType: { format: 'raw' } });
    // With the raw media type a file arrives as a string; a directory still arrives as JSON.
    const data: unknown = response.data;
    if (typeof data !== 'string') {
      throw new Error(`${filePath} at ${ref.substring(0, 7)} is not a file`);
    }
    return data;
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
}

// rejectPullRequestFile fails when a file that decides the result is committed, since a pull
// request can then change it: a baseline in --new mode, or the core binary. On other events the
// code has been merged, so it is trusted.
export async function rejectPullRequestFile(file: string, what: string, instead: string): Promise<void> {
  if (github.context.payload.pull_request && await trackedPath(file)) {
    throw new Error(`${what} ${file} is committed in the repository, so a pull request could change it and pass its own check. ${instead}`);
  }
}
