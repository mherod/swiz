import { type StopAction, stopActionId } from "../../src/stop-actions.ts"
import { branchRecoveryAdvice, CHECK_UPSTREAM } from "../../src/utils/git-context-messages.ts"
import { hasOnlyPeerOwnedChanges } from "../../src/utils/session-file-ownership.ts"
import type { GitContext } from "./types.ts"

function recovery(
  ctx: GitContext,
  reason: string,
  instruction: string,
  state?: StopAction["state"]
): StopAction {
  return {
    id: stopActionId(ctx.cwd, "recovery", ctx.gitStatus.branch),
    kind: "recovery",
    state,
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
      "Confirm the checkout and session, then retry ownership discovery before staging or changing branches.",
      "hold"
    )
  }
  const peer = ctx.ownership.ownership.editedByOthers[0]
  if (peer) {
    return recovery(
      ctx,
      `A peer session has uncommitted changes in ${JSON.stringify(peer)}.`,
      "Leave peer files untouched. Recheck ownership after the peer commits before continuing Git operations.",
      "hold"
    )
  }
  return undefined
}

function workflowHold(ctx: GitContext): StopAction | undefined {
  return ownershipHold(ctx) ?? branchHold(ctx)
}

/** A peer can release this hold. The session must still address its own work and branch policy. */
export function hasPeerOnlyPushHold(ctx: GitContext): boolean {
  return (
    !!ctx.gitStatus.upstream &&
    hasOnlyPeerOwnedChanges(ctx.gitStatus.lines, ctx.ownership) &&
    !branchHold(ctx)
  )
}

function branchHold(ctx: GitContext): StopAction | undefined {
  const advice = branchRecoveryAdvice(
    ctx.gitStatus.branch,
    {
      ...ctx,
      collaborationMode: ctx.collabMode,
    },
    ctx.hasUncommitted || ctx.gitStatus.ahead > 0
  )
  if (!advice) return undefined
  const step = ctx.trunkMode
    ? ctx.strictNoDirectMain
      ? "Preserve local work and inspect the conflicting branch policies with `swiz settings show --project`."
      : "Preserve local changes and inspect `git worktree list` for the primary checkout or an existing PR branch."
    : "Check `gh pr list --state open` and declare the feature branch and integration base before moving work."
  return {
    ...recovery(
      ctx,
      `Check the branch policy for ${ctx.gitStatus.branch} before proceeding.`,
      step
    ),
    title: "Confirm the delivery branch",
    doneWhen: "Local work is preserved and the intended branch satisfies project policy.",
  }
}

/** The commit-only gate must never surface remote work, even on a diverged branch. */
export function buildCommitStopAction(ctx: GitContext): StopAction {
  const hold = workflowHold(ctx)
  if (hold) return hold
  const owned = ctx.ownership.known ? ctx.ownership.ownership.editedByUs : []
  const lines = owned.length ? owned : ctx.gitStatus.lines
  const total = lines.length
  const first = lines[0]
  const example = first ? `, including ${JSON.stringify(first)}` : ""
  const target = total === 1 && first ? JSON.stringify(first) : `${total} files${example}`
  const reason = `Uncommitted changes detected in ${target}.`
  if (!owned.length) {
    return recovery(
      ctx,
      reason,
      "Review the diff. Use FileOwnership to claim only changes confirmed as yours and disown known peer changes."
    )
  }
  return {
    id: stopActionId(ctx.cwd, "commit", ctx.gitStatus.branch),
    kind: "commit",
    title: "Commit this session's changes",
    reason,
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
  const hold = workflowHold(ctx)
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
    return recovery(ctx, `The upstream for ${branch} is missing.`, CHECK_UPSTREAM)
  }
  if (behind > 0) return syncAction(ctx)
  if (!ctx.hasRemote || ahead <= 0) return undefined
  return pushAction(ctx)
}
