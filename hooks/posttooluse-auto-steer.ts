#!/usr/bin/env bun
/**
 * PostToolUse hook: auto-steer — types a steering prompt into the active terminal
 * when a request has been scheduled by another hook via `scheduleAutoSteer()`.
 *
 * Handles these trigger types during PostToolUse:
 *   - `next_turn`              — deliver on every PostToolUse cycle (default)
 *   - `after_commit`           — deliver when the tool was a Bash `git commit`
 *   - `after_all_tasks_complete` — deliver when all session tasks are completed
 *   - `task_created`           — deliver when the tool was a TaskCreate
 *   - `task_updated`           — deliver when the tool was a TaskUpdate
 *   - `task_completed`         — deliver when a TaskUpdate set status to completed
 *
 * The `asap` trigger is delivered at schedule time (see scheduleAutoSteer), not
 * here, and `on_session_stop` is delivered by the Stop blocking strategy.
 *
 * Consumes scheduled requests from the SQLite queue and types them into the
 * agent's own iTerm2 pane, or into the focused window when the pane is unknown.
 * This is an async fire-and-forget hook — it does not block tool execution.
 *
 * Terminal detection is injected into the payload by src/commands/dispatch.ts
 * (the CLI process has the terminal env vars; the daemon does not).
 *
 * Dual-mode: SwizHook + runSwizHookAsMain.
 */

import type { AutoSteerTrigger } from "../src/auto-steer-store.ts"
import { getAutoSteerStore } from "../src/auto-steer-store.ts"
import type { SwizHook, SwizHookOutput } from "../src/SwizHook.ts"
import { runSwizHookAsMain } from "../src/SwizHook.ts"
import { sanitizeSessionId } from "../src/session-id.ts"
import { readHookTasks } from "../src/tasks/task-recovery.ts"
import {
  isAnyProviderTaskCreateTool,
  isAnyProviderTaskUpdateTool,
  isShellTool,
} from "../src/tool-matchers.ts"
import { shouldDeferAutoSteerForForegroundChatApp } from "../src/utils/auto-steer-foreground.ts"
import {
  autoSteerTargetFromPayload,
  consumeAutoSteerRequest,
  deliverAutoSteer,
  isAppleScriptTerminalApp,
  renderQueuedAutoSteerRequest,
} from "../src/utils/auto-steer-helpers.ts"
import { GIT_COMMIT_RE } from "../src/utils/shell-patterns.ts"
import type { TerminalApp } from "../src/utils/terminal-detection.ts"
import { detectTerminal } from "../src/utils/terminal-detection.ts"

function hasCommitTrigger(
  store: ReturnType<typeof getAutoSteerStore>,
  safeSession: string,
  rec: Record<string, any>
): boolean {
  if (!store.hasPending(safeSession, "after_commit")) return false
  const toolName = (rec.tool_name as string) ?? ""
  const toolInput = (rec.tool_input as { command?: string } | undefined) ?? {}
  const command = toolInput.command ?? ""
  return isShellTool(toolName) && GIT_COMMIT_RE.test(command)
}

async function hasAllTasksCompleteTrigger(
  store: ReturnType<typeof getAutoSteerStore>,
  safeSession: string,
  input: Record<string, any>
): Promise<boolean> {
  if (!store.hasPending(safeSession, "after_all_tasks_complete")) return false
  const tasks = await readHookTasks(input)
  return (
    tasks.length > 0 && tasks.every((t) => t.status === "completed" || t.status === "cancelled")
  )
}

function hasTaskCreatedTrigger(
  store: ReturnType<typeof getAutoSteerStore>,
  safeSession: string,
  rec: Record<string, any>
): boolean {
  if (!store.hasPending(safeSession, "task_created")) return false
  return isAnyProviderTaskCreateTool((rec.tool_name as string) ?? "")
}

function hasTaskUpdatedTrigger(
  store: ReturnType<typeof getAutoSteerStore>,
  safeSession: string,
  rec: Record<string, any>
): boolean {
  if (!store.hasPending(safeSession, "task_updated")) return false
  return isAnyProviderTaskUpdateTool((rec.tool_name as string) ?? "")
}

function hasTaskCompletedTrigger(
  store: ReturnType<typeof getAutoSteerStore>,
  safeSession: string,
  rec: Record<string, any>
): boolean {
  if (!store.hasPending(safeSession, "task_completed")) return false
  if (!isAnyProviderTaskUpdateTool((rec.tool_name as string) ?? "")) return false
  const status = (rec.tool_input as { status?: string } | undefined)?.status
  return status === "completed"
}

export async function getTriggersToDeliver(
  store: ReturnType<typeof getAutoSteerStore>,
  safeSession: string,
  sessionId: string,
  rec: Record<string, any>,
  terminalApp: TerminalApp
): Promise<AutoSteerTrigger[]> {
  const triggers: AutoSteerTrigger[] = []
  if (!isAppleScriptTerminalApp(terminalApp)) return triggers

  if (store.hasPending(safeSession, "next_turn")) {
    triggers.push("next_turn")
  }

  if (hasCommitTrigger(store, safeSession, rec)) {
    triggers.push("after_commit")
  }

  if (await hasAllTasksCompleteTrigger(store, safeSession, { ...rec, session_id: sessionId })) {
    triggers.push("after_all_tasks_complete")
  }

  if (hasTaskCreatedTrigger(store, safeSession, rec)) {
    triggers.push("task_created")
  }

  if (hasTaskUpdatedTrigger(store, safeSession, rec)) {
    triggers.push("task_updated")
  }

  if (hasTaskCompletedTrigger(store, safeSession, rec)) {
    triggers.push("task_completed")
  }

  return triggers
}

async function deliverTriggers(
  sessionId: string,
  triggersToDeliver: AutoSteerTrigger[],
  terminal: { app: TerminalApp; name: string } | undefined,
  graceInput: Record<string, any>
) {
  const app = terminal?.app ?? detectTerminal().app
  const store = getAutoSteerStore()
  const sent = new Set<string>()
  for (const trigger of triggersToDeliver) {
    const req = await consumeAutoSteerRequest(sessionId, trigger)
    if (req && !sent.has(req.message)) {
      const message = await renderQueuedAutoSteerRequest(sessionId, req, graceInput)
      const delivery = await deliverAutoSteer(message, app, autoSteerTargetFromPayload(graceInput))
      if (delivery === "not-sent") {
        // The pane was busy or a chat app was in front. Re-enqueueing a fresh
        // row would be rejected by the delivered-row dedup window, so the
        // consumed row itself is returned to the queue for the next cycle.
        store.requeue(req.id)
      } else {
        // An uncertain message is not retried either: it may already be typed.
        sent.add(req.message)
      }
    }
  }
}

export async function evaluatePosttooluseAutoSteer(input: unknown): Promise<SwizHookOutput> {
  if (!input || typeof input !== "object") return {}
  const rec = input as Record<string, any>

  const sessionId = (rec.session_id as string) ?? ""
  if (!sessionId) return {}

  const safeSession = sanitizeSessionId(sessionId)
  if (!safeSession) return {}

  const store = getAutoSteerStore()
  const terminal = rec._terminal as { app: TerminalApp; name: string } | undefined
  const terminalApp = terminal?.app ?? detectTerminal().app
  const triggersToDeliver = await getTriggersToDeliver(
    store,
    safeSession,
    sessionId,
    rec,
    terminalApp
  )

  if (triggersToDeliver.length === 0) return {}
  if (await shouldDeferAutoSteerForForegroundChatApp()) return {}

  await deliverTriggers(sessionId, triggersToDeliver, terminal, rec)

  store.prune()
  return {}
}

const posttooluseAutoSteer: SwizHook<Record<string, any>> = {
  name: "posttooluse-auto-steer",
  event: "postToolUse",
  timeout: 35,
  async: true,
  requiredSettings: ["autoSteer"],

  run(input) {
    return evaluatePosttooluseAutoSteer(input)
  },
}

export default posttooluseAutoSteer

if (import.meta.main) {
  await runSwizHookAsMain(posttooluseAutoSteer)
}
