/**
 * Main orchestration logic for the unified ship checklist.
 *
 * Coordinates context resolution, parallel workflow collection,
 * result unification, and stop output generation.
 */

import { mergeActionPlanIntoTasks } from "../../src/action-plan.ts"
import { shouldAnnounceGithubDeferral } from "../../src/gh-call-window.ts"
import {
  deferGithubAdvice,
  deferredGithubCheck,
  optionalGithubCheck,
} from "../../src/github-advisories.ts"
import type { SwizHookOutput } from "../../src/SwizHook.ts"
import type { StopHookInput } from "../../src/schemas.ts"
import { compareStopActions } from "../../src/stop-actions.ts"
import { blockStopObj } from "../../src/utils/hook-response.ts"
import { completeSessionTask, createSessionTask } from "../../src/utils/session-task-io.ts"
import type { GitWorkflowCollectResult } from "../stop-git-status/types.ts"
import { collectGitWorkflowStop, markPushPrompted } from "../stop-git-status.ts"
import { buildIssueStopAction } from "../stop-personal-repo-issues/action-plan.ts"
import { updateCooldown } from "../stop-personal-repo-issues/cooldown.ts"
import {
  collectPersonalRepoIssuesStopParsed,
  type PersonalRepoIssuesCollect,
} from "../stop-personal-repo-issues/evaluate.ts"
import { formatStopMessage } from "./action-plan.ts"
import { collectCiWorkflow } from "./ci-workflow.ts"
import { resolveShipChecklistContext } from "./context.ts"
import type { ShipChecklistResult, WorkflowStep } from "./types.ts"

const SHIP_CHECKLIST_TASK_SUBJECT = "Complete ship checklist before stopping"
const SHIP_CHECKLIST_COMPLETION_EVIDENCE = "note:ship checklist passed"

function nextChecklistStep(steps: WorkflowStep[]): WorkflowStep | undefined {
  return steps.toSorted((a, b) => compareStopActions(a.action, b.action))[0]
}

function collectGitStep(result: GitWorkflowCollectResult | null): WorkflowStep | null {
  if (result?.kind === "block") {
    return { kind: "git", summary: result.summary, planSteps: result.steps, action: result.action }
  }
  if (result?.kind === "hookOutput" && "reason" in result.output) {
    return { kind: "git", summary: result.output.reason, planSteps: [result.output.reason] }
  }
  return null
}

async function isProjectAffiliated(sessionId: string, cwd: string): Promise<boolean> {
  const { getSessionIdsForProject } = await import("../../src/tasks/task-resolver.ts")
  const { projectKeyFromCwd } = await import("../../src/project-key.ts")
  const projectKey = projectKeyFromCwd(cwd)
  const projectSessionIds = await getSessionIdsForProject(projectKey)
  return projectSessionIds.has(sessionId)
}

async function mergeChecklistStepsIntoTasks(
  next: WorkflowStep,
  sessionId: string,
  cwd: string
): Promise<void> {
  if (next.kind === "issues" && !(await isProjectAffiliated(sessionId, cwd))) return
  const plan = next.action
    ? [next.action.title, [next.action.instruction, next.action.doneWhen]]
    : next.planSteps
  await mergeActionPlanIntoTasks(plan, sessionId, cwd)
}

export async function prepareBlockingChecklistTasks(
  result: ShipChecklistResult,
  sessionId: string,
  cwd: string
): Promise<void> {
  await createSessionTask(
    sessionId,
    "stop-ship-checklist-task-created",
    SHIP_CHECKLIST_TASK_SUBJECT,
    "Complete the selected action, then reassess the remaining checklist findings.",
    cwd
  )
  const next = nextChecklistStep(result.steps)
  // The checklist task alone tracks a handoff. A separate repair or publication
  // task would keep blocking after the session reports why it cannot proceed.
  if (!next || next.startup || next.action?.pushRange) return
  await mergeChecklistStepsIntoTasks(next, sessionId, cwd)
  if (next.kind === "issues") {
    await updateCooldown(sessionId, cwd)
  }
  if (next.kind === "git") {
    await markPushPrompted(sessionId)
  }
}

async function collectHosted<T>(
  enabled: boolean,
  deferred: boolean,
  read: () => Promise<T>
): Promise<T | typeof deferredGithubCheck | null> {
  if (!enabled) return null
  return deferred ? deferredGithubCheck : await optionalGithubCheck(read)
}

function issueWorkflowStep(
  result: PersonalRepoIssuesCollect | null | typeof deferredGithubCheck
): WorkflowStep | null {
  if (!result || result === deferredGithubCheck) return null
  return {
    kind: "issues",
    summary: "Found unresolved issues that need attention.",
    planSteps: result.planSteps,
    action: buildIssueStopAction(result.stopCtx),
  }
}

/** Collect independent local and hosted findings, retaining unverified results. */
export async function collectShipChecklistStopParsed(
  input: StopHookInput
): Promise<ShipChecklistResult | null> {
  // Load context and prerequisite settings
  const context = await resolveShipChecklistContext(input)
  if (!context) return null
  const deferred = (context.gates.ci || context.gates.issues) && (await deferGithubAdvice(input))

  // Collect all three workflows in parallel
  const [gitResult, ciResult, issuesResult] = await Promise.all([
    context.gates.git ? collectGitWorkflowStop(input, context.deliveryOnly) : Promise.resolve(null),
    collectHosted(context.gates.ci, deferred, () => collectCiWorkflow(input, context.deliveryOnly)),
    collectHosted(context.gates.issues, deferred, () => collectPersonalRepoIssuesStopParsed(input)),
  ])

  return combineFindings(gitResult, ciResult, issuesResult)
}

/** Acknowledgement applies to the CI step alone. Preserve other blockers and deferrals. */
function combineFindings(
  gitResult: GitWorkflowCollectResult | null,
  ciResult: WorkflowStep | null | typeof deferredGithubCheck,
  issuesResult: PersonalRepoIssuesCollect | null | typeof deferredGithubCheck
): ShipChecklistResult {
  const ci = ciResult === deferredGithubCheck ? null : ciResult
  const unavailableCi = ci?.startup?.acknowledged ? ci.summary : undefined
  const steps = [
    collectGitStep(gitResult),
    unavailableCi ? null : ci,
    issueWorkflowStep(issuesResult),
  ].filter((step) => step !== null)

  return {
    blocked: steps.length > 0,
    unavailableCi,
    githubDeferred: ciResult === deferredGithubCheck || issuesResult === deferredGithubCheck,
    steps,
    context:
      [gitResult?.kind === "ok" && gitResult.context, unavailableCi].filter(Boolean).join("\n\n") ||
      undefined,
  }
}

/**
 * Main entry point: evaluate ship checklist and return SwizHookOutput.
 * Emits blockStopObj with unified action plan if any workflows are blocking.
 */
export async function evaluateStopShipChecklist(input: StopHookInput): Promise<SwizHookOutput> {
  try {
    const result = await collectShipChecklistStopParsed(input)
    if (!result) return {}
    const context = [result.context, githubDeferralNotice(input, result)]
      .filter(Boolean)
      .join("\n\n")
    if (!result.blocked || result.steps.length === 0) {
      await settleShipChecklistTask(input, result)
      return context ? { systemMessage: context } : {}
    }

    const message = [context, formatStopMessage(result.steps)].filter(Boolean).join("\n\n")
    const sessionId = input.session_id
    const cwd = input.cwd ?? process.cwd()
    if (sessionId) {
      await prepareBlockingChecklistTasks(result, sessionId, cwd)
    }

    // Never hide an unmigrated workflow's recovery constraints behind a compact action.
    const actions = result.steps.flatMap((step) => (step.action ? [step.action] : []))
    return {
      ...blockStopObj(message),
      ...(actions.length === result.steps.length ? { _stopActions: actions } : {}),
    }
  } catch {
    // Fail-open: any unhandled errors don't block stop
    return {}
  }
}

type CompleteShipChecklistTask = typeof completeSessionTask

function githubDeferralNotice(
  input: StopHookInput,
  result: ShipChecklistResult
): string | undefined {
  if (
    shouldAnnounceGithubDeferral(
      input.session_id,
      input.cwd ?? process.cwd(),
      !!result.githubDeferred
    )
  ) {
    return "GitHub issue, PR and CI checks are deferred. Resume hosted verification with swiz gh --identity when the API is available."
  }
  return undefined
}

/** Completing the local checklist never certifies a pending push or an unavailable run. */
export async function settleShipChecklistTask(
  input: StopHookInput,
  result: ShipChecklistResult | null,
  completeTask: CompleteShipChecklistTask = completeSessionTask
): Promise<boolean> {
  if (
    !result ||
    result.githubDeferred ||
    result.blocked ||
    result.steps.length > 0 ||
    !input.session_id
  ) {
    return false
  }

  const handoff = result.context || result.unavailableCi
  return await completeTask(input.session_id, SHIP_CHECKLIST_TASK_SUBJECT, {
    cwd: input.cwd ?? process.cwd(),
    evidence: handoff ? `note:${handoff}` : SHIP_CHECKLIST_COMPLETION_EVIDENCE,
  })
}
