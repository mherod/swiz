/**
 * Context resolution for branch conflict detection.
 *
 * Resolves prerequisites: git repo, current branch, default branch, fork topology.
 * Returns null if any prerequisite is missing (fail-open).
 */

import { detectForkTopology, forkRemoteRef, git } from "../../src/git-helpers.ts"
import {
  deferGithubAdvice,
  deferredGithubCheck,
  optionalGithubCheck,
} from "../../src/github-advisories.ts"
import { isGitRepoForHookPayload } from "../../src/repository-capability.ts"
import type { StopHookInput } from "../../src/schemas.ts"
import { getDefaultBranch, isDefaultBranch } from "../../src/utils/git-utils.ts"
import { cleanPeerBranch } from "../../src/utils/session-branch-ownership.ts"
import type { BranchCheckContext } from "./types.ts"

export async function resolveBranchCheckContext(
  input: StopHookInput
): Promise<BranchCheckContext | null> {
  const cwd = input.cwd ?? process.cwd()

  if (!(await isGitRepoForHookPayload(input, cwd))) return null

  const branch = await git(["branch", "--show-current"], cwd)
  if (!branch) return null

  const defaultBranch = await getDefaultBranch(cwd)
  if (isDefaultBranch(branch, defaultBranch)) return null
  if ((await cleanPeerBranch(input)) === branch) return null

  const forkCheck = (await deferGithubAdvice(input))
    ? deferredGithubCheck
    : await optionalGithubCheck(() => detectForkTopology(cwd))
  const fork = forkCheck === deferredGithubCheck ? null : forkCheck
  const preferredRemoteRef = forkRemoteRef(defaultBranch, fork)
  const defaultRemoteRef = (await git(["rev-parse", "--verify", preferredRemoteRef], cwd))
    ? preferredRemoteRef
    : defaultBranch

  return {
    cwd,
    branch,
    defaultBranch,
    defaultRemoteRef,
    forkTopology: fork,
    githubDeferred: forkCheck === deferredGithubCheck,
  }
}
