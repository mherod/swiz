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
import { reportedPushRange, reviewPush } from "./push-handoff.ts"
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
        "A `git push` is currently running in the background for this repository.\n\n" +
          "Wait for it to complete before stopping. If you started it, read its output. " +
          "If another session did, run `git status -sb` once it ends to see whether your " +
          "commits were pushed. Then try stopping again."
      )
    }
    if (await isPushCooldownActive(sessionId, cwd, branch, pushCooldownMinutes)) {
      // A changed range needs fresh review even while the previous prompt cools down.
      if (!(await reportedPushRange(input).catch(() => undefined))) return {}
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

function deliveryTask(ctx: GitContext, action: ReturnType<typeof buildGitStopAction>) {
  if (action?.kind === "recovery") return { willNeedPush: false, taskSubject: action.title }
  const { ahead, behind } = ctx.gitStatus
  return {
    willNeedPush: ahead > 0 || (ctx.hasUncommitted && ctx.hasRemote),
    taskSubject: selectTaskSubject(ctx.hasUncommitted, ahead, behind),
  }
}

/** Collect the plan for both the standalone stop and the combined shipping checklist. */
async function collectGitWorkflowStopAfterDetachedCheck(
  input: StopHookInput,
  deliveryOnly = false
): Promise<GitWorkflowCollectResult> {
  const ctx = await resolveGitContext(input)
  if (!ctx) return { kind: "ok" }
  if (!hasOutstandingGitWork(ctx, deliveryOnly)) return satisfiedGitResult(ctx)

  const { action, pending } = await reviewPush(input, ctx, buildGitStopAction(ctx))
  if (pending) return { kind: "ok", context: pending }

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
    unresolvedUpstream,
    branch,
    upstream,
    collabMode,
    trunkMode,
    defaultBranch,
    strictNoDirectMain: ctx.strictNoDirectMain,
    pushCooldownMinutes: ctx.pushCooldownMinutes,
    hookPayload: input as Record<string, unknown>,
    ownership: ctx.ownership,
  })
  if (action?.pushRange) steps.push(action.instruction)
  const { willNeedPush, taskSubject } = deliveryTask(ctx, action)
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
    action,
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
  const action = buildCommitStopAction(ctx)
  let steps: ReturnType<typeof buildGitWorkflowSections>
  if (ctx.ownership.known) {
    reason = appendSessionFileOwnershipContext(reason, ctx.ownership.ownership)
    if (action.kind === "recovery") {
      steps = [action.instruction]
    } else if (ctx.gitStatus.branch === "(detached)") {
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
    action.kind === "recovery" ? action.title : "Commit uncommitted changes",
    action.instruction,
    ctx.cwd
  )
  return withStopAction(blockStopObj(`${reason}\n\n${formatActionPlan(steps)}`), action)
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
  // Do not leave an impossible publication task after a permitted local handoff.
  if (!r.action?.pushRange) {
    await createSessionTask(
      r.sessionId,
      "stop-git-workflow-task-created",
      r.taskSubject,
      r.taskDesc,
      r.cwd
    )
  }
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
