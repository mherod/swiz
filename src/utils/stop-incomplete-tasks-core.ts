/**
 * Core logic for the stop-incomplete-tasks check.
 *
 * Shared by:
 *   - hooks/stop-incomplete-tasks.ts (subprocess hook)
 *   - src/commands/dispatch.ts (in-process fast path for stop events)
 *
 * Returns a hook result object ({ decision, reason }) or null when no block
 * is needed, so each consumer can emit it in its own way.
 */

import { formatActionPlan } from "../action-plan.ts"
import { isCurrentAgent } from "../agent-paths.ts"
import type { HookOutput } from "../schemas.ts"
import { stopRelevance } from "../stop-urgency.ts"
import {
  buildTaskReviewInstruction,
  getTaskToolName,
  type TaskReviewInstructionContext,
} from "../tasks/task-governance-messages.ts"
import {
  getSessionTasksDir,
  hasSessionTasksDir,
  isIncompleteTaskStatus,
  readSessionTasksUnioned,
  type SessionTask,
} from "../tasks/task-recovery.ts"
import { compareTaskIds } from "../tasks/task-repository.ts"
import { isTaskSubjectCarryoverDeferral } from "../tasks/task-subject-deferral.ts"
import { indexTasksById, openBlockersOf } from "../tasks/task-topology.ts"
import { stopIncompleteTasksLogPath } from "../temp-paths.ts"
import { blockStopObj } from "./hook-response.ts"

// ─── Incomplete detail formatting ───────────────────────────────────────────

/** Pass the current goal's relevance to the prerequisites that can advance it.
 * Only propagate improvements so even a cyclic queue terminates. */
function rankOpenTasks(open: SessionTask[]) {
  const tasks = open.map((task) => ({ ...task, blockedBy: task.blockedBy ?? [] }))
  const byId = indexTasksById(tasks)
  const rows = tasks.map((task) => ({
    task,
    blockers: openBlockersOf(task, byId),
    relevance: stopRelevance(`Task #${task.id} ${task.subject}`),
    active: Number(task.status === "in_progress"),
    frees: 0,
  }))
  const ranks = new Map(rows.map((row) => [row.task.id, row]))
  for (const { blockers } of rows) {
    if (blockers.length === 1) ranks.get(blockers[0]!)!.frees++
  }
  const queue = [...rows]
  for (const row of queue) {
    for (const id of row.blockers) {
      const parent = ranks.get(id)!
      if (row.relevance <= parent.relevance && row.active <= parent.active) continue
      parent.relevance = Math.max(row.relevance, parent.relevance)
      parent.active = Math.max(row.active, parent.active)
      queue.push(parent)
    }
  }
  return rows.sort(
    (a, b) =>
      Number(!!a.blockers.length) - Number(!!b.blockers.length) ||
      b.relevance - a.relevance ||
      b.active - a.active ||
      b.frees - a.frees ||
      compareTaskIds(a.task.id, b.task.id) ||
      a.task.id.localeCompare(b.task.id)
  )
}

export function getIncompleteDetails(allTasks: SessionTask[]): string[] {
  const open = allTasks
    .filter((t) => t.id && t.id !== "null")
    .filter((t): t is SessionTask => isIncompleteTaskStatus(t.status))
    .filter((t) => !isTaskSubjectCarryoverDeferral(t.subject))
  return rankOpenTasks(open).map(({ task }) => `${task.subject} (task #${task.id})`)
}

// ─── Public entry point ─────────────────────────────────────────────────────

/**
 * Check whether a session has incomplete tasks that should block stop.
 *
 * Reads task files and returns a block result when incomplete tasks remain,
 * or null when stop is allowed.
 */
async function logStopDiagnostic(message: string): Promise<void> {
  try {
    const { appendFile } = await import("node:fs/promises")
    const line = `[${new Date().toISOString()}] stop-incomplete-tasks: ${message}\n`
    await appendFile(stopIncompleteTasksLogPath(), line)
  } catch {
    // best-effort logging
  }
}

export interface CheckIncompleteTasksOptions extends TaskReviewInstructionContext {
  /** Session cwd from the hook payload; unions the project-keyed task store. Never `process.cwd()`. */
  cwd?: string | null
}

export async function checkIncompleteTasks(
  sessionId: string,
  home: string,
  options: CheckIncompleteTasksOptions = {}
): Promise<HookOutput | null> {
  if (isCurrentAgent("gemini")) {
    await logStopDiagnostic(`skip: gemini agent (session=${sessionId.slice(0, 8)})`)
    return null
  }

  const tasksDir = getSessionTasksDir(sessionId, home)
  if (!tasksDir) {
    await logStopDiagnostic(`skip: no tasksDir (session=${sessionId.slice(0, 8)}, home=${home})`)
    return null
  }

  // Use direct disk read — not cache-backed readSessionTasksFresh — because the
  // daemon's TaskStateCache can contain phantom tasks from inline PostToolUse
  // hooks that processed subagent skill transcripts (e.g. /commit, /push).
  // Union in the project-keyed store so an MCP-driven session isn't read as an
  // empty queue and waved through the gate.
  const allTasks = await readSessionTasksUnioned(sessionId, options.cwd, home)
  const tasksDirExists = allTasks.length > 0 || (await hasSessionTasksDir(sessionId, home))

  await logStopDiagnostic(
    `read: session=${sessionId.slice(0, 8)} tasks=${allTasks.length} dirExists=${tasksDirExists} ` +
      `statuses=${allTasks.map((t) => `${t.id}:${t.status}`).join(",")}`
  )

  if (!tasksDirExists || allTasks.length === 0) {
    await logStopDiagnostic(`allow: no tasks found (session=${sessionId.slice(0, 8)})`)
    return null
  }

  const incompleteDetails = getIncompleteDetails(allTasks)
  if (incompleteDetails.length === 0) {
    await logStopDiagnostic(
      `allow: all tasks complete (session=${sessionId.slice(0, 8)}, total=${allTasks.length})`
    )
    return null
  }

  await logStopDiagnostic(
    `BLOCK: ${incompleteDetails.length} incomplete (session=${sessionId.slice(0, 8)}): ${incompleteDetails.join("; ")}`
  )

  const sourceCtx = buildTaskReviewInstruction(options)
  const taskUpdateToolName = options.taskUpdateToolName ?? getTaskToolName("TaskUpdate")
  const completionStep = taskUpdateToolName
    ? `If the work is already done, use ${taskUpdateToolName} to mark each current-session task as completed.`
    : "If the work is already done, mark each current-session task as completed in the current planning surface."

  return blockStopObj(
    formatActionPlan(
      [
        ...incompleteDetails,
        sourceCtx,
        completionStep,
        "If the work is still needed, complete it before stopping.",
      ],
      {
        translateToolNames: true,
        header: "There are tasks that need your attention before we can finish the session:",
      }
    )
  )
}
