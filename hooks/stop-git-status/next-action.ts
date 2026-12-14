import { type StopAction, stopActionId } from "../../src/stop-actions.ts"
import type { GitContext } from "./types.ts"

function recovery(ctx: GitContext, reason: string, instruction: string): StopAction {
  return {
    id: stopActionId(ctx.cwd, "recovery", ctx.gitStatus.branch),
    kind: "recovery",
    title: "Check repository state",
    reason,
    instruction,
    doneWhen: "Repository state and file ownership are confirmed.",
  }
}

/** An ownership hold must never turn into a commit, switch or push instruction. */
function ownershipHold(ctx: GitContext): StopAction | undefined {
  if (!ctx.ownership.known) {
    return recovery(
      ctx,
      `Ownership discovery is unavailable (${ctx.ownership.reason}).`,
      "Confirm the checkout and session, then retry ownership discovery before staging or changing branches."
    )
  }
  const peer = ctx.ownership.ownership.editedByOthers[0]
  if (peer) {
    return recovery(
      ctx,
      `A peer session has uncommitted changes in ${JSON.stringify(peer)}.`,
      "Leave peer files untouched. Recheck ownership after the peer commits before continuing Git operations."
    )
  }
  return undefined
}

/** The commit-only gate must never surface remote work, even on a diverged branch. */
export function buildCommitStopAction(ctx: GitContext): StopAction {
  const hold = ownershipHold(ctx)
  if (hold) return hold
  const { total, lines } = ctx.gitStatus
  const first = (ctx.ownership.known && ctx.ownership.ownership.editedByUs[0]) || lines[0]
  const example = first ? `, including ${JSON.stringify(first)}` : ""
  const target = total === 1 && first ? JSON.stringify(first) : `${total} files${example}`
  return {
    id: stopActionId(ctx.cwd, "commit", ctx.gitStatus.branch),
    kind: "commit",
    title: "Commit this session's changes",
    reason: `Uncommitted changes detected in ${target}.`,
    instruction: "Review the diff and commit only changes confirmed as yours.",
    doneWhen: "This session's edits are committed.",
  }
}

function syncAction(ctx: GitContext): StopAction {
  const { branch, behind, ahead } = ctx.gitStatus
  return {
    id: stopActionId(ctx.cwd, "sync", ctx.upstream),
    kind: "sync",
    title: "Synchronize the current branch",
    reason: `${branch} is ${behind} commit${behind === 1 ? "" : "s"} behind ${ctx.upstream}${ahead ? ` and ${ahead} ahead` : ""}.`,
    instruction: "Integrate the upstream changes and resolve any conflicts before pushing.",
    doneWhen: "The branch includes all upstream commits.",
  }
}

function pushAction(ctx: GitContext): StopAction {
  const { branch, ahead } = ctx.gitStatus
  if (ctx.trunkMode && (ctx.strictNoDirectMain || branch !== ctx.defaultBranch)) {
    return recovery(
      ctx,
      `The trunk policy for ${ctx.defaultBranch} prevents a direct push from ${branch}.`,
      "Check the project branch settings and preserve local commits before publishing."
    )
  }
  const policy =
    ctx.trunkMode && branch === ctx.defaultBranch
      ? `Run /push on ${branch}.`
      : ctx.strictNoDirectMain
        ? `Use /push with a feature branch and PR. Direct pushes to ${ctx.defaultBranch} are prohibited.`
        : "Run /push under the configured branch policy."
  return {
    id: stopActionId(ctx.cwd, "push", ctx.upstream),
    kind: "push",
    title: `Publish ${ahead} local commit${ahead === 1 ? "" : "s"}`,
    reason: `${branch} is ${ahead} commit${ahead === 1 ? "" : "s"} ahead of ${ctx.upstream}.`,
    instruction: policy,
    doneWhen: "Remote parity is confirmed and the CI outcome is recorded.",
  }
}

/** Select the first safe operation for the actual Git state. */
export function buildGitStopAction(ctx: GitContext): StopAction | undefined {
  if (ctx.hasUncommitted) return buildCommitStopAction(ctx)
  const hold = ownershipHold(ctx)
  if (hold) return hold
  const { branch, ahead, behind, upstreamGone, upstream } = ctx.gitStatus
  if (branch === "(detached)") {
    return recovery(
      ctx,
      "HEAD is detached.",
      "Inspect git status --short --branch and preserve the current commit before switching."
    )
  }
  if (upstreamGone || (ctx.hasRemote && !upstream)) {
    return recovery(
      ctx,
      `The upstream for ${branch} is missing.`,
      "Inspect git branch -vv and restore the intended tracking branch."
    )
  }
  if (behind > 0) return syncAction(ctx)
  if (!ctx.hasRemote || ahead <= 0) return undefined
  return pushAction(ctx)
}
