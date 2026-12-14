import { z } from "zod"
import type { ActionPlanItem } from "./action-plan.ts"
import type { SwizHookOutput } from "./SwizHook.ts"
import type { HookOutput } from "./schemas.ts"
import { compactStopMessage, renderStopFinding } from "./stop-feedback.ts"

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

// Older checks have no action metadata. Rank them by what they check, never by
// the wording of a heading, a filename in a diff or the length of a checklist.
const HOOK_PRIORITY = new Map<string, number>([
  ["stop-secret-scanner", ORDER.security],
  ["stop-workflow-permissions", ORDER.security + 1],
  ["stop-unowned-changes", ORDER.recovery - 1],
  ["stop-branch-conflicts", ORDER.recovery],
  ["stop-git-status", ORDER.recovery],
  ["stop-ship-checklist", ORDER.commit],
  ["stop-quality-checks", ORDER.repair],
  ["stop-lint-staged", ORDER.repair],
  ["stop-suppression-patterns", ORDER.repair],
  ["stop-lockfile-drift", ORDER.repair],
  ["stop-large-files", ORDER.repair],
  ["stop-non-default-branch", ORDER.sync],
  ["stop-pr-changes-requested", ORDER.verify],
  ["stop-pr-feedback", ORDER.verify],
  ["stop-pr-description", ORDER.verify + 1],
  ["stop-incomplete-tasks", ORDER.task],
  ["stop-completion-auditor", ORDER.task + 1],
  ["stop-offensive-language", ORDER.task + 1],
  ["stop-required-skills", ORDER.handoff],
  ["stop-memory-size", ORDER.handoff + 1],
  ["stop-memory-update-reminder", ORDER.handoff + 2],
  ["stop-personal-repo-issues", ORDER.issue],
  ["stop-dependabot-prs", ORDER.issue + 1],
  ["stop-todo-tracker", ORDER.issue + 1],
  ["stop-upstream-branch-count", ORDER.issue + 1],
  ["stop-auto-continue", ORDER.continuation],
  ["stop-lifecycle-tasks", ORDER.continuation + 1],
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

/** Human intervention precedes automation. Custom checks still precede publication.
 * Tie-break on stable identities so a change in completion order cannot change the result. */
export function selectStopAction(findings: StopFinding[]): {
  reason: string
  humanRequired: boolean
} | null {
  const candidates = findings.flatMap((finding) => {
    const hook = finding.file.replace(/^.*[\\/]/, "").replace(/\.ts$/, "")
    const actions = finding.humanRequired || !finding.actions.length ? [undefined] : finding.actions
    return actions.map((action) => ({
      finding,
      hook,
      action,
      id: action?.id ?? hook,
      priority: finding.humanRequired
        ? -1
        : action
          ? stopActionPriority(action)
          : (HOOK_PRIORITY.get(hook) ?? ORDER.sync + 1),
    }))
  })
  const selected = candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.id.localeCompare(b.id) ||
      a.hook.localeCompare(b.hook) ||
      a.finding.reason.localeCompare(b.finding.reason)
  )[0]
  if (!selected) return null
  const { action, finding, hook } = selected
  const humanRequired = finding.humanRequired ?? false
  const reason = action
    ? renderStopAction(action)
    : renderStopFinding(hook, finding.reason, humanRequired)
  return { reason, humanRequired }
}
