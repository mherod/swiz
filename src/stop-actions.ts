import { z } from "zod"
import type { ActionPlanItem } from "./action-plan.ts"
import type { SwizHookOutput } from "./SwizHook.ts"
import type { HookOutput } from "./schemas.ts"
import { compactStopMessage, renderStopFinding } from "./stop-feedback.ts"
import { isWarningDiagnostic, stopRelevance, stopSpecificity } from "./stop-urgency.ts"

/** Internal hook-to-dispatch data. Never sent in the final agent envelope. */
export const stopActionSchema = z.object({
  id: z.string().trim().min(1),
  kind: z.enum([
    "security",
    "recovery",
    "repair",
    "commit",
    "sync",
    "verify",
    "push",
    "task",
    "handoff",
    "issue",
    "continuation",
  ]),
  title: z.string().trim().min(1),
  reason: z.string().trim().min(1),
  instruction: z.string().trim().min(1),
  doneWhen: z.string().trim().min(1),
  /** Identifies the reviewed outgoing range. Never authorizes publication. */
  pushRange: z.string().min(1).optional(),
  /** Observed state, used only to compare actions in the same category. */
  state: z.enum(["hold", "failed", "unverified", "waiting"]).optional(),
})

export type StopAction = z.infer<typeof stopActionSchema>

const ORDER: Record<StopAction["kind"], number> = {
  security: 0,
  recovery: 10,
  repair: 15,
  commit: 20,
  sync: 30,
  verify: 40,
  push: 50,
  task: 60,
  handoff: 70,
  issue: 80,
  continuation: 90,
}

export function stopActionPriority(action?: StopAction): number {
  return action ? ORDER[action.kind] : ORDER.recovery
}

// Older reports have no structured action. The optional second number preserves
// their default order only when urgency and task evidence are equal.
const HOOK_PRIORITY = new Map<string, [category: number, fallback?: number]>([
  ["stop-secret-scanner", [ORDER.security]],
  ["stop-workflow-permissions", [ORDER.security + 1]],
  ["stop-unowned-changes", [ORDER.recovery - 1]],
  ["stop-branch-conflicts", [ORDER.recovery]],
  ["stop-git-status", [ORDER.recovery]],
  ["stop-ship-checklist", [ORDER.commit]],
  ["stop-quality-checks", [ORDER.repair]],
  ["stop-lint-staged", [ORDER.repair]],
  ["stop-suppression-patterns", [ORDER.repair]],
  ["stop-lockfile-drift", [ORDER.repair]],
  ["stop-large-files", [ORDER.repair]],
  ["stop-non-default-branch", [ORDER.sync]],
  ["stop-pr-changes-requested", [ORDER.verify]],
  ["stop-pr-feedback", [ORDER.verify]],
  ["stop-pr-description", [ORDER.verify, 1]],
  ["stop-incomplete-tasks", [ORDER.task]],
  ["stop-completion-auditor", [ORDER.task, 1]],
  ["stop-offensive-language", [ORDER.task, 1]],
  ["stop-required-skills", [ORDER.handoff]],
  ["stop-memory-size", [ORDER.handoff, 1]],
  ["stop-memory-update-reminder", [ORDER.handoff, 2]],
  ["stop-personal-repo-issues", [ORDER.issue]],
  ["stop-dependabot-prs", [ORDER.issue, 1]],
  ["stop-todo-tracker", [ORDER.issue, 1]],
  ["stop-upstream-branch-count", [ORDER.issue, 1]],
  ["stop-auto-continue", [ORDER.continuation]],
  ["stop-lifecycle-tasks", [ORDER.continuation, 1]],
])

export interface StopFinding {
  file: string
  reason: string
  actions: StopAction[]
  humanRequired?: boolean
}

/** Use the same source fields for inline dispatch and direct script execution. */
export function readStopFinding(file: string, output: HookOutput): StopFinding {
  const reason = [
    output.reason,
    output.stopReason,
    output.hookSpecificOutput?.additionalContext,
    output.systemMessage,
  ].find((value) => typeof value === "string" && value.trim())
  return {
    file,
    reason: reason ?? "",
    actions: readStopActions(output._stopActions),
    humanRequired: output.resolution === "human-required",
  }
}

export function readStopActions(value: z.input<z.ZodUnknown>): StopAction[] {
  const parsed = z.array(stopActionSchema).min(1).safeParse(value)
  return parsed.success ? parsed.data : []
}

export function withStopAction(output: SwizHookOutput, action?: StopAction): SwizHookOutput {
  return action ? { ...output, _stopActions: [action] } : output
}

export function stopActionPlan(
  action: StopAction | undefined,
  fallback: ActionPlanItem[]
): ActionPlanItem[] {
  return action ? [action.title, [action.instruction, action.doneWhen]] : fallback
}

/** IDs include the repository and target, so distinct repositories never collapse. */
export function stopActionId(cwd: string, operation: string, target = ""): string {
  return JSON.stringify([cwd, operation, target])
}

export function renderStopAction(action: StopAction): string {
  // The full plan, including completion criteria, stays available to the task store.
  if (action.kind === "continuation") return compactStopMessage(action.title)
  const cause = action.kind === "issue" ? `${action.title} — ${action.reason}` : action.reason
  return compactStopMessage(cause, action.instruction, action.title)
}

function legacyState(hook: string, message: string): StopAction["state"] {
  if (hook === "stop-lint-staged") return message.startsWith("TIMEOUT:") ? "unverified" : "failed"
  if (hook === "stop-pr-changes-requested" || hook === "stop-pr-feedback") {
    if (/has (?:requested changes|merge conflicts)\./.test(message)) return "failed"
  }
  if (hook === "stop-lifecycle-tasks") return "waiting"
  return undefined
}

function availability(reason: string, state?: StopAction["state"]): number {
  if (state === "hold") return -1
  if (state === "waiting") return 2
  return isWarningDiagnostic(reason) ? 1 : 0
}

function urgency(reason: string, state?: StopAction["state"]) {
  return {
    availability: availability(reason, state),
    relevance: stopRelevance(reason),
    evidence: state === "failed" ? -1 : state === "unverified" ? 1 : 0,
    specificity: stopSpecificity(reason),
  }
}

function actionCandidate(action: StopAction, hook = "") {
  const reason = renderStopAction(action)
  return {
    reason,
    hook,
    id: action.id,
    humanRequired: false,
    priority: stopActionPriority(action),
    routine: 0,
    ...urgency(reason, action.state),
  }
}

function legacyCandidate(finding: StopFinding, hook: string) {
  const humanRequired = finding.humanRequired ?? false
  const reason = renderStopFinding(hook, finding.reason, humanRequired)
  const [category, routine = 0] = HOOK_PRIORITY.get(hook) ?? [ORDER.sync + 1]
  return {
    reason,
    hook,
    id: hook,
    humanRequired,
    priority: humanRequired ? -1 : category,
    routine,
    ...urgency(reason, legacyState(hook, reason)),
  }
}

type Candidate = ReturnType<typeof actionCandidate>

/** Safety and category always win. Within a category, preserve a hold, prefer
 * work that can proceed now, then the current target and the best evidence.
 * Neither hook completion order nor the size of a report is a ranking signal. */
function compareCandidates(a: Candidate, b: Candidate): number {
  return (
    a.priority - b.priority ||
    a.availability - b.availability ||
    b.relevance - a.relevance ||
    a.evidence - b.evidence ||
    b.specificity - a.specificity ||
    a.routine - b.routine ||
    a.id.localeCompare(b.id) ||
    a.hook.localeCompare(b.hook) ||
    a.reason.localeCompare(b.reason)
  )
}

/** Use the same decision for the task written by the ship checklist. */
export function compareStopActions(a?: StopAction, b?: StopAction): number {
  if (!a || !b) return stopActionPriority(a) - stopActionPriority(b) || Number(!!a) - Number(!!b)
  return compareCandidates(actionCandidate(a), actionCandidate(b))
}

export function selectStopAction(findings: StopFinding[]): {
  reason: string
  humanRequired: boolean
  /** The hook that raised the selected finding, without its folder or extension. */
  hook: string
} | null {
  const candidates = findings.flatMap((finding) => {
    const hook = finding.file.replace(/^.*[\\/]/, "").replace(/\.ts$/, "")
    if (finding.humanRequired || !finding.actions.length) return [legacyCandidate(finding, hook)]
    return finding.actions.map((action) => actionCandidate(action, hook))
  })
  const selected = candidates.sort(compareCandidates)[0]
  if (!selected) return null
  return { reason: selected.reason, humanRequired: selected.humanRequired, hook: selected.hook }
}
