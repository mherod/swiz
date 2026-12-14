/**
 * Main orchestration module for stop-git-status.
 *
 * Resolves context, runs validators, builds action plan, and returns blocking output.
 * Exported for composition with stop-ship-checklist.
 */

import { formatActionPlan } from "../../src/action-plan.ts"
import type { SwizHookOutput } from "../../src/SwizHook.ts"
import type { StopHookInput } from "../../src/schemas.ts"
import { withStopAction } from "../../src/stop-actions.ts"
import { stopContinuationModeForHook } from "../../src/stop-continuation.ts"
import { blockStopObj } from "../../src/utils/hook-response.ts"
import {
  appendSessionFileOwnershipContext,
  buildOwnershipHoldReason,
} from "../../src/utils/session-file-ownership.ts"
import { createSessionTask } from "../../src/utils/session-task-io.ts"
import { buildCommitSteps, buildDetachedSteps, buildGitWorkflowSections } from "./action-plan.ts"
import { detectBackgroundPush } from "./background-push-detector.ts"
import { resolveGitContext } from "./context.ts"
import { collectDetachedWorktreeStop } from "./detached-recovery.ts"
import { buildCommitStopAction, buildGitStopAction } from "./next-action.ts"
import { isPushCooldownActive, markPushPrompted } from "./push-cooldown-validator.ts"
import { buildTaskDesc, describeRemoteState, selectTaskSubject } from "./remote-state-validator.ts"
import type { GitContext, GitWorkflowCollectResult } from "./types.ts"
import { buildUncommittedReason } from "./uncommitted-changes-validator.ts"

/**
 * Check for push cooldown or in-flight push.
 * Returns early decision or null to continue evaluation.
 */
async function checkPushCooldownOrInFlight(input: StopHookInput): Promise<SwizHookOutput | null> {
  const ctx = await resolveGitContext(input)
  if (!ctx) return null

  const {
    hasUncommitted,
    sessionId,
    cwd,
    gitStatus: { ahead, behind, branch },
    pushCooldownMinutes,
  } = ctx

  if (hasUnresolvedUpstream(ctx) || branch === "(detached)") return null

  if (!hasUncommitted && ahead > 0 && behind === 0) {
    if (await detectBackgroundPush(cwd)) {
      return blockStopObj(
        "A `git push` is currently running in the background.\n\n" +
          "Wait for it to complete before stopping. " +
          "Check the background task output with `TaskOutput <task-id>` to verify it succeeded, " +
          "then try stopping again."
      )
    }
    if (await isPushCooldownActive(sessionId, cwd, branch, pushCooldownMinutes)) {
      return {}
    }
  }

  return null
}

function hasUnresolvedUpstream(ctx: GitContext): boolean {
  return ctx.gitStatus.upstreamGone || (ctx.hasRemote && !ctx.gitStatus.upstream)
}

function hasOutstandingGitWork(ctx: GitContext, deliveryOnly: boolean): boolean {
  if (deliveryOnly) return hasPendingDelivery(ctx)
  const { ahead, behind, branch } = ctx.gitStatus
  return (
    ctx.hasUncommitted ||
    ahead > 0 ||
    behind > 0 ||
    hasUnresolvedUpstream(ctx) ||
    branch === "(detached)"
  )
}

function satisfiedGitResult(ctx: GitContext): GitWorkflowCollectResult {
  if (!ctx.ownership.known || ctx.gitStatus.total === 0) return { kind: "ok" }
  const peer = ctx.ownership.ownership.editedByOthers[0]
  const example = peer ? ` in ${JSON.stringify(peer)}` : ""
  return {
    kind: "ok",
    context: appendSessionFileOwnershipContext(
      `Another active session owns uncommitted changes${example}.\nA commit is not required to stop. Leave peer files untouched.`,
      ctx.ownership.ownership
    ),
  }
}

/**
 * Evaluate git status without blocking.
 * Used by stop-ship-checklist to merge git, CI, and issues into one action plan.
 */
async function collectGitWorkflowStopAfterDetachedCheck(
  input: StopHookInput,
  deliveryOnly = false
): Promise<GitWorkflowCollectResult> {
  const ctx = await resolveGitContext(input)
  if (!ctx) return { kind: "ok" }
  if (!hasOutstandingGitWork(ctx, deliveryOnly)) return satisfiedGitResult(ctx)

  const {
    hasUncommitted,
    hasRemote,
    upstream,
    cwd,
    collabMode,
    trunkMode,
    defaultBranch,
    sessionId,
    gitStatus,
  } = ctx

  const { branch, ahead, behind } = gitStatus
  const unresolvedUpstream = hasUnresolvedUpstream(ctx)

  const details = hasUncommitted
    ? buildUncommittedReason(gitStatus, upstream, behind)
    : describeRemoteState(branch, upstream, ahead, behind)
  const summary = `${ctx.summary}\n\n${details}`

  const steps = buildGitWorkflowSections({
    summary,
    hasUncommitted,
    hasRemote,
    behind,
    ahead,
    branch,
    upstream,
    collabMode,
    trunkMode,
    defaultBranch,
    hookPayload: input as Record<string, unknown>,
    ownership: ctx.ownership,
  })
  if (unresolvedUpstream && branch !== "(detached)") {
    steps.push(
      "Inspect upstream tracking with git branch -vv and resolve the missing upstream before stopping."
    )
  }

  const willNeedPush = branch !== "(detached)" && (ahead > 0 || (hasUncommitted && hasRemote))
  const taskSubject = selectTaskSubject(hasUncommitted, ahead, behind)
  const taskDesc = buildTaskDesc({ cwd, hasUncommitted, branch, upstream, behind, ahead })

  return {
    kind: "block",
    summary,
    steps,
    willNeedPush,
    sessionId,
    cwd,
    taskSubject,
    taskDesc,
    action: buildGitStopAction(ctx),
  }
}

export async function collectGitWorkflowStop(
  input: StopHookInput,
  deliveryOnly = false
): Promise<GitWorkflowCollectResult> {
  if (deliveryOnly) return await collectGitWorkflowStopAfterDetachedCheck(input, true)
  const detachedWorktree = await collectDetachedWorktreeStop(input)
  if (detachedWorktree) return detachedWorktree
  return await collectGitWorkflowStopAfterDetachedCheck(input)
}

/** Pulling an otherwise clean branch or repairing another worktree is not idle delivery. */
function hasPendingDelivery(ctx: GitContext): boolean {
  return (
    ctx.hasUncommitted ||
    ctx.gitStatus.ahead > 0 ||
    (ctx.gitStatus.branch !== "(detached)" && hasUnresolvedUpstream(ctx))
  )
}

/** With auto-continue disabled, require only preservation of this session's dirty files. */
async function evaluateUncommittedChanges(input: StopHookInput): Promise<SwizHookOutput> {
  const ctx = await resolveGitContext(input)
  if (!ctx) return {}
  if (!ctx.hasUncommitted) {
    const result = satisfiedGitResult(ctx)
    return result.kind === "ok" && result.context ? { systemMessage: result.context } : {}
  }

  // Omit remote-state prose as well as actions: neither should request a push or pull.
  let reason = buildUncommittedReason(ctx.gitStatus, ctx.upstream, 0)
  let steps: ReturnType<typeof buildGitWorkflowSections>
  if (ctx.ownership.known) {
    reason = appendSessionFileOwnershipContext(reason, ctx.ownership.ownership)
    if (ctx.gitStatus.branch === "(detached)") {
      steps = buildDetachedSteps(ctx.ownership.ownership)
    } else {
      const [header, subSteps] = buildCommitSteps(input, ctx.ownership.ownership)
      steps = [header, ...subSteps]
    }
  } else {
    steps = [buildOwnershipHoldReason(ctx.ownership)]
  }
  await createSessionTask(
    ctx.sessionId,
    "stop-git-workflow-task-created",
    "Commit uncommitted changes",
    `Commit this session's uncommitted changes in ${ctx.cwd}.`,
    ctx.cwd
  )
  return withStopAction(
    blockStopObj(`${reason}\n\n${formatActionPlan(steps)}`),
    buildCommitStopAction(ctx)
  )
}

async function evaluateDetachedWorktree(input: StopHookInput): Promise<SwizHookOutput | null> {
  const detachedWorktree = await collectDetachedWorktreeStop(input)
  if (detachedWorktree?.kind === "hookOutput") return detachedWorktree.output
  if (detachedWorktree?.kind === "block") {
    await createSessionTask(
      detachedWorktree.sessionId,
      "stop-git-workflow-task-created",
      detachedWorktree.taskSubject,
      detachedWorktree.taskDesc,
      detachedWorktree.cwd
    )
    return withStopAction(
      blockStopObj(`${detachedWorktree.summary}\n\n${formatActionPlan(detachedWorktree.steps)}`),
      detachedWorktree.action
    )
  }
  return null
}

async function evaluateFullGitWorkflow(
  input: StopHookInput,
  deliveryOnly: boolean
): Promise<SwizHookOutput> {
  const detached = deliveryOnly ? null : await evaluateDetachedWorktree(input)
  if (detached) return detached

  const pushShortCircuit = await checkPushCooldownOrInFlight(input)
  if (pushShortCircuit !== null) return pushShortCircuit

  const r = await collectGitWorkflowStopAfterDetachedCheck(input, deliveryOnly)
  if (r.kind === "ok") return r.context ? { systemMessage: r.context } : {}
  if (r.kind === "hookOutput") return r.output

  if (r.willNeedPush) await markPushPrompted(r.sessionId)
  await createSessionTask(
    r.sessionId,
    "stop-git-workflow-task-created",
    r.taskSubject,
    r.taskDesc,
    r.cwd
  )
  return withStopAction(blockStopObj(r.summary + formatActionPlan(r.steps)), r.action)
}

/**
 * Main evaluation: check git status and return blocking output or empty object.
 */
export async function evaluateStopGitStatus(input: StopHookInput): Promise<SwizHookOutput> {
  const mode = await stopContinuationModeForHook(input)
  if (mode === "commit") return await evaluateUncommittedChanges(input)
  return await evaluateFullGitWorkflow(input, mode === "delivery")
}
