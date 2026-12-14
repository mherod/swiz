/**
 * Local merge validator.
 *
 * Checks for textual conflicts using git merge-tree.
 * Returns conflict count and behind count.
 */

import { git } from "../../src/git-helpers.ts"
import { countMergeTreeConflicts } from "../../src/worktree-preservation.ts"
import type { BranchCheckContext, GitMergeState } from "./types.ts"

export async function getGitMergeState(ctx: BranchCheckContext): Promise<GitMergeState | null> {
  // Once the base contains HEAD, there is no branch work to salvage, however far it advanced.
  const counts = await git(
    [
      "--no-replace-objects",
      "rev-list",
      "--left-right",
      "--count",
      `HEAD...${ctx.defaultRemoteRef}`,
    ],
    ctx.cwd
  )
  const [ahead, behind] = counts.split(/\s+/).map(Number)
  if (!ahead || !behind) return null

  const mergeBase = await git(["merge-base", "HEAD", ctx.defaultRemoteRef], ctx.cwd)
  if (!mergeBase) return null

  const mergeTree = await git(["merge-tree", mergeBase, "HEAD", ctx.defaultRemoteRef], ctx.cwd)
  const conflictCount = countMergeTreeConflicts(mergeTree)

  return {
    conflictCount,
    behindCount: behind,
  }
}

export const STALE_BRANCH_THRESHOLD = 50

export function hasTextualConflicts(merge: GitMergeState | null): boolean {
  return (merge?.conflictCount ?? 0) > 0
}

export function isStaleBranch(merge: GitMergeState | null): boolean {
  return (merge?.behindCount ?? 0) >= STALE_BRANCH_THRESHOLD
}
