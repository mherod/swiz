/**
 * Formatting module for branch conflict output.
 *
 * Builds blocking messages for conflicts and diverged branches.
 */

import type { SwizHookOutput } from "../../src/SwizHook.ts"
import { skillAdvice } from "../../src/skill-utils.ts"
import { blockStopObj } from "../../src/utils/hook-response.ts"
import type { BranchCheckContext, GitHubPRState, GitMergeState } from "./types.ts"

export function buildConflictReason(
  header: string,
  defaultBranch: string,
  defaultRemoteRef: string
): string {
  const steps = [
    "Check `git status --short --branch` and preserve any local changes. If an operation is in progress, resolve it in place.",
    `Verify the actual integration base before updating the branch. The project default is ${defaultRemoteRef}.`,
    "For a shared branch, use a permitted history-preserving update or coordinate with its owner before rewriting published commits.",
  ]
  if (defaultBranch === "main") {
    steps.push(
      skillAdvice(
        "rebase-onto-main",
        "Use /rebase-onto-main only if main is the verified base and the rebase is authorized.",
        "Rebase only on a verified base when permitted and the checkout is clean."
      )
    )
  }
  steps.push(
    "Resolve conflicts, stage only the resolved paths and continue the operation reported by Git. Verify the result before /push."
  )
  return header + steps.join("\n")
}

export function buildPRConflictOutput(ctx: BranchCheckContext, pr: GitHubPRState): SwizHookOutput {
  const header = `We should resolve these conflicts: PR #${pr.number} for branch '${ctx.branch}' has merge conflicts (GitHub: mergeable=CONFLICTING, mergeStateStatus=${pr.mergeStateStatus}).\n\n${pr.url}\nCheck \`gh pr view ${pr.number} --json headRefName,baseRefName\`.\n\n`
  return blockStopObj(buildConflictReason(header, ctx.defaultBranch, ctx.defaultRemoteRef))
}

export function buildTextualConflictOutput(
  ctx: BranchCheckContext,
  merge: GitMergeState
): SwizHookOutput {
  const header = `We should resolve these conflicts: branch '${ctx.branch}' conflicts with ${ctx.defaultRemoteRef}.\n\n${merge.conflictCount} conflict(s) detected — ${merge.behindCount} commit(s) on ${ctx.defaultRemoteRef} not yet in this branch.\n\n`
  return blockStopObj(buildConflictReason(header, ctx.defaultBranch, ctx.defaultRemoteRef))
}

export function buildStaleBranchOutput(
  ctx: BranchCheckContext,
  merge: GitMergeState,
  threshold: number
): SwizHookOutput {
  const salvageAdvice = [
    "Check `git branch -vv`, `git worktree list` and any open PR before moving work.",
    "Preserve the existing commits. For linked trunk work, preview `swiz worktree mainline .` from the linked checkout.",
    skillAdvice(
      "pr-salvage",
      "Use /pr-salvage only if a replacement PR is permitted. Declare the target branch and integration base first.",
      "Otherwise update the existing branch from its verified base, respecting project policy and branch ownership."
    ),
  ].join("\n")
  return blockStopObj(
    `Branch '${ctx.branch}' is ${merge.behindCount} commit(s) behind ${ctx.defaultRemoteRef} (threshold: ${threshold}).\n\n` +
      `This branch is significantly behind its base. Verify integration even without textual conflicts.\n\n` +
      salvageAdvice
  )
}
