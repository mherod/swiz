/**
 * Context resolution for stop-pr-changes-requested hook.
 *
 * Collects PR metadata and settings with fail-open on missing prerequisites.
 */

import { getCollaborationModePolicy } from "../../src/collaboration-policy.ts"
import { getOpenPrForBranch, git, hasGhCli, isGitHubRemote } from "../../src/git-helpers.ts"
import { isGitRepoForHookPayload } from "../../src/repository-capability.ts"
import type { StopHookInput } from "../../src/schemas.ts"
import {
  getEffectiveSwizSettings,
  readProjectSettings,
  readSwizSettings,
} from "../../src/settings.ts"
import {
  getCurrentGitHubUser,
  getDefaultBranch,
  getRepoNameWithOwner,
  isDefaultBranch,
} from "../../src/utils/git-utils.ts"
import { cleanPeerBranch } from "../../src/utils/session-branch-ownership.ts"
import type { PRCheckContext } from "./types.ts"

async function shouldCheckReviews(cwd: string, input: StopHookInput): Promise<boolean> {
  if (!hasGhCli() || !(await isGitRepoForHookPayload(input, cwd))) return false
  const [globalSettings, projectSettings] = await Promise.all([
    readSwizSettings(),
    readProjectSettings(cwd),
  ])
  const effective = getEffectiveSwizSettings(globalSettings, input.session_id, projectSettings)
  if (!getCollaborationModePolicy(effective.collaborationMode).requirePeerReview) return false
  return (await isGitHubRemote(cwd)) && !(await cleanPeerBranch(input))
}

export async function resolvePRCheckContext(input: StopHookInput): Promise<PRCheckContext | null> {
  const cwd = input.cwd ?? process.cwd()
  if (!(await shouldCheckReviews(cwd, input))) return null

  // Resolve current branch, default branch, repo, and current user in parallel
  const [branch, defaultBranch, repo, currentUser] = await Promise.all([
    git(["branch", "--show-current"], cwd),
    getDefaultBranch(cwd),
    getRepoNameWithOwner(cwd),
    getCurrentGitHubUser(cwd),
  ])

  // Fail open: missing critical data
  if (!branch) return null
  if (isDefaultBranch(branch, defaultBranch)) return null
  if (!repo) return null

  // Resolve open PR for current branch
  const pr = await getOpenPrForBranch<{
    number: number
    title: string
    author?: { login?: string }
  }>(branch, cwd, "number,title,author")

  if (!pr) return null

  return { cwd, sessionId: input.session_id, pr, repo, currentUser }
}
