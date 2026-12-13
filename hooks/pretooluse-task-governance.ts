#!/usr/bin/env bun

// Consolidated task governance PreToolUse hooks.
//
// Contains 4 hook objects covering:
//   1. TaskUpdate schema validation — blocks unsupported fields
//   2. Task subject validation — denies compound task subjects
//   3. Task requirement enforcement — blocks Edit/Write/Bash without proper tasks
//   4. TaskUpdate completion governance — blocks swiz CLI, rate-limits completions
//
// Each hook is exported as a named export for manifest registration.
// Original files are thin wrappers for standalone subprocess execution.

import { formatActionPlan, mergeActionPlanIntoTasks } from "../src/action-plan.ts"
import {
  agentDefinitelySupportsTaskList,
  agentHasTaskListToolForHookPayload,
  agentHasTaskToolsForHookPayload,
  detectCurrentAgentFromEnv,
  detectCurrentAgentFromHookPayload,
} from "../src/agent-paths.ts"
import { formatDuration } from "../src/format-duration.ts"
import { getHomeDirOrNull } from "../src/home.ts"
import { projectKeyFromCwd } from "../src/project-key.ts"
import { isGitRepoForHookPayload } from "../src/repository-capability.ts"
import type { RunSwizHookAsMainOptions, SwizHookOutput, SwizToolHook } from "../src/SwizHook.ts"
import {
  preToolUseAllow,
  preToolUseAllowWithContext,
  preToolUseDeny,
  preToolUseDenyTaskFileAccess,
  preToolUseDenyWithSystemMessage,
} from "../src/SwizHook.ts"
import { TASK_UPDATE_ALLOWED_FIELDS, toolHookInputSchema } from "../src/schemas.ts"
import { resolveSafeSessionId } from "../src/session-id.ts"
import {
  getEffectiveSwizSettings,
  readProjectSettings,
  readProjectState,
  readSwizSettings,
} from "../src/settings.ts"
import {
  getRecentlyUsedToolsForCurrentSession,
  hasActiveSkillForHookPayload,
} from "../src/skill-utils.ts"
import { createTaskStoreForHookPayload } from "../src/task-roots.ts"
import {
  isTaskOwnedBySession,
  readSessionOwnedTaskIds,
} from "../src/tasks/session-task-ownership.ts"
import { hasHealthyPendingTaskBuffer } from "../src/tasks/task-buffer-health.ts"
import {
  isBlockedSwizTaskFilesCommand,
  isBlockedSwizTasksCliCommand,
  isBlockedTaskFilePath,
  isTaskRecoveryShellCommand,
  SWIZ_TASKS_CLI_DENY_MESSAGE,
} from "../src/tasks/task-cli-governance.ts"
import { getCurrentComplianceEntry } from "../src/tasks/task-compliance-history.ts"
import {
  applyTaskUpdateEvent,
  needsReconciliation,
  overlayEventState,
} from "../src/tasks/task-event-state.ts"
import { pendingCompletionRefusal } from "../src/tasks/task-evidence.ts"
import {
  isWithinUserMessageGrace,
  USER_MESSAGE_GRACE_MS,
} from "../src/tasks/task-governance-grace.ts"
import {
  buildTaskGovernanceMessage,
  buildTaskGovernancePreview,
  formatTaskStateLead,
  getTaskToolName,
  SWIZ_TASKS_FILES_DENY_MESSAGE,
  TASKLIST_CONFIRM_STEP,
  TASKLIST_STABILITY_STEP,
  type TaskGovernanceMessageRequest,
} from "../src/tasks/task-governance-messages.ts"
import { replaceTaskGovernanceSynonyms } from "../src/tasks/task-governance-rephrasing.ts"
import { fetchIssueHints } from "../src/tasks/task-issue-hints.ts"
import {
  countPendingByScope,
  projectQueueTasks,
  TASK_QUEUE_RECOVERY,
  taskOwnershipSuffix,
} from "../src/tasks/task-queue-view.ts"
import {
  applyCacheTaskUpdate,
  formatTaskSubjectsForDisplay,
  isIncompleteTaskStatus,
  isTerminalTaskStatus,
} from "../src/tasks/task-recovery.ts"
import {
  parseTaskId,
  readTaskRecordsAcrossStores,
  type TaskStoreKey,
  taskRecordReference,
} from "../src/tasks/task-repository.ts"
// validateLastTaskStanding removed — handleTaskCompletion now checks full governance thresholds
import {
  CANONICAL_TASKLIST_SYNC_MAX_AGE_MS,
  readCanonicalTaskListSyncAtMs,
  writeCanonicalTaskListSyncSentinel,
} from "../src/tasks/task-state-cache.ts"
import { isTaskSubjectWorkDeferral } from "../src/tasks/task-subject-deferral.ts"
import {
  applyTaskUpdatePreview,
  duplicateSubjectSeverity,
  findDuplicateSubjectCollision,
  findDuplicateSubjectGroups,
  type TaskSubjectEntry,
  taskIdIsInDuplicateGroups,
} from "../src/tasks/task-subject-duplicates.ts"
import { detect, formatMessage } from "../src/tasks/task-subject-validation.ts"
import { getTaskCurrentDurationMs, getTaskLastUpdatedMs } from "../src/tasks/task-timing.ts"
import {
  checkInProgressLimit,
  MAX_IN_PROGRESS_TASKS_PER_PROJECT,
} from "../src/tasks/task-wip-limit.ts"
import { SWIZ_INCOMING_ROOT } from "../src/temp-paths.ts"
import {
  isAnyProviderTaskCreateTool,
  isAnyProviderTaskListTool,
  isAnyProviderTaskUpdateTool,
  isCodeChangeTool,
  isEditTool,
  isFileEditTool,
  isShellTool,
  isTaskCreateTool,
  isTaskListTool,
  isWriteTool,
} from "../src/tool-matchers.ts"
import {
  collectToolCallOutcomes,
  getCurrentSessionTaskToolStats,
  type ToolCallOutcome,
} from "../src/transcript-summary.ts"
import { scheduleAutoSteer } from "../src/utils/auto-steer-helpers.ts"
import { hasFileInTree } from "../src/utils/file-utils.ts"
import { messageFromUnknownError } from "../src/utils/hook-json-helpers.ts"
import { hsoPreToolUseAdvisory } from "../src/utils/hook-specific-output.ts"
import {
  readNativeTaskToolAvailability,
  shouldEnforceTaskGovernance,
} from "../src/utils/inline-hook-helpers.ts"
import { isReadOnlyInspectionCommand } from "../src/utils/shell-patterns.ts"
import { resolveSessionLines } from "../src/utils/transcript.ts"

// ─── Shared governance infrastructure ──────────────────────────────────────

/**
 * True when this session provably lacks the native task tools.
 *
 * Governance reads the native task store, which only the native tools write to. When they are
 * missing, every gate sees an empty queue and prescribes a remedy the agent cannot perform —
 * blocking Edit/Write/Bash with no reachable escape. Standing down is the only safe behaviour;
 * the MCP task tools write to a different store and do not satisfy these checks.
 *
 * Fails open: anything short of proven absence keeps governance active.
 */
async function nativeTaskToolsProvenAbsent(
  input: Record<string, any> | undefined
): Promise<boolean> {
  const sessionId = typeof input?.session_id === "string" ? input.session_id : null
  const transcriptPath = typeof input?.transcript_path === "string" ? input.transcript_path : null
  const availability = await readNativeTaskToolAvailability(
    sessionId,
    SWIZ_INCOMING_ROOT,
    transcriptPath
  )
  return !shouldEnforceTaskGovernance(availability)
}

interface GovernanceThresholds {
  minIncomplete: number
  minPending: number
  minInProgress: number
}

const GOVERNANCE_THRESHOLDS = {
  strict: { minIncomplete: 2, minPending: 1, minInProgress: 1 },
  relaxed: { minIncomplete: 1, minPending: 0, minInProgress: 0 },
  "local-dev": { minIncomplete: 1, minPending: 0, minInProgress: 0 },
} as const

function taskUpdateToolName(): string {
  return getTaskToolName("TaskUpdate")
}

function taskCreateToolName(): string {
  return getTaskToolName("TaskCreate")
}

function taskHomeForInput(input: Record<string, any>): string | undefined {
  const value = input._taskHome
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function taskStoreForInput(input: Record<string, any>) {
  const home = taskHomeForInput(input)
  return home ? createTaskStoreForHookPayload(input, home) : createTaskStoreForHookPayload(input)
}

/** Distinguish unavailable bookkeeping from validation or unrelated hook failures. */
class TaskStateReadError extends Error {
  constructor(cause: unknown) {
    super(messageFromUnknownError(cause), { cause })
    this.name = "TaskStateReadError"
  }
}

/**
 * Governance-facing task read.
 *
 * Reads the agent's session-keyed store unioned with the project-keyed store the MCP server writes
 * to, so a session driven through `mcp__*__Task*` is not judged against an empty queue (#823).
 */
async function readTasksForInput(input: Record<string, any>, sessionId: string) {
  const cwd = typeof input.cwd === "string" ? input.cwd : ""
  const projectKey = cwd ? projectKeyFromCwd(cwd) : undefined
  try {
    const records = await readTaskRecordsAcrossStores(
      sessionId,
      projectKey,
      taskStoreForInput(input).tasksDir
    )
    return projectQueueTasks(records).map((task, index) => {
      const record = records[index]!
      if (parseTaskId(record.task.id).prefix !== null) return task
      // Native #1 can only name this session's #1. Keep other owners visible
      // for project counts without treating them as native mutation targets.
      const current = record.storeKey.kind === "session" && record.storeKey.id === sessionId
      return { ...task, id: current ? record.task.id : taskRecordReference(record) }
    })
  } catch (cause) {
    throw new TaskStateReadError(cause)
  }
}

function hasTaskGovernanceSurface(input: Record<string, any>, _toolName?: string): boolean {
  return agentHasTaskToolsForHookPayload(input)
}

function resolveGovernanceThresholds(
  auditStrictness: string,
  autoContinue?: boolean
): GovernanceThresholds {
  const mode = auditStrictness as keyof typeof GOVERNANCE_THRESHOLDS
  const base = GOVERNANCE_THRESHOLDS[mode] ?? GOVERNANCE_THRESHOLDS.strict
  if (autoContinue === false) {
    return {
      minIncomplete: Math.min(base.minIncomplete, 1),
      minPending: 0,
      minInProgress: base.minInProgress,
    }
  }
  return base
}

function taskGovernanceMessage(
  input: Record<string, any>,
  request: TaskGovernanceMessageRequest
): string {
  return buildTaskGovernanceMessage(request, {
    translationAgent: detectCurrentAgentFromHookPayload(input),
  })
}

function isCodexTaskGovernanceExempt(input: Record<string, any>): boolean {
  return detectCurrentAgentFromHookPayload(input)?.id === "codex"
}

function denyTaskGovernance(
  request: TaskGovernanceMessageRequest,
  input?: Record<string, any>
): SwizHookOutput {
  const reason = input ? taskGovernanceMessage(input, request) : buildTaskGovernanceMessage(request)
  const preview = buildTaskGovernancePreview(request)
  if (preview) return preToolUseDenyWithSystemMessage(reason, preview)
  return preToolUseDeny(reason)
}

// ═══════════════════════════════════════════════════════════════════════════
// § 1. TaskUpdate Schema Validation
// ═══════════════════════════════════════════════════════════════════════════

export const taskupdateSchemaHook: SwizToolHook = {
  name: "pretooluse-taskupdate-schema",
  event: "preToolUse",
  matcher: "TaskUpdate",
  timeout: 5,

  run(rawInput) {
    const input = rawInput as Record<string, any>
    const toolName = String(input.tool_name ?? "")
    // The broad Task matcher also reaches this hook for agent delegation with worktree isolation.
    if (!isNativeTaskTool(toolName) || !hasTaskGovernanceSurface(input, toolName)) return {}
    const toolInput: Record<string, any> = (input.tool_input as Record<string, any>) ?? {}

    const unsupported = Object.keys(toolInput).filter((k) => !TASK_UPDATE_ALLOWED_FIELDS.has(k))
    if (unsupported.length > 0) {
      const allowed = [...TASK_UPDATE_ALLOWED_FIELDS].join(", ")
      const reason =
        `${taskUpdateToolName()} received unsupported field(s): ${unsupported.map((f) => `\`${f}\``).join(", ")}.\n\n` +
        `Allowed fields: ${allowed}.`
      return preToolUseDeny(reason)
    }

    return {}
  },
}

// ═══════════════════════════════════════════════════════════════════════════
// § 2. Task Subject Validation
// ═══════════════════════════════════════════════════════════════════════════

export const taskSubjectValidationHook: SwizToolHook = {
  name: "pretooluse-task-subject-validation",
  event: "preToolUse",
  matcher: "TaskCreate|TodoWrite",
  timeout: 5,

  async run(rawInput) {
    const input = rawInput as Record<string, any>
    if (!agentHasTaskToolsForHookPayload(input)) return {}
    const toolInput = input.tool_input as Record<string, any> | undefined
    const subject: string = (toolInput?.subject as string) ?? ""

    const duplicateOutcome = await checkTaskCreateSubjectGovernance(input, subject)
    if (duplicateOutcome) {
      // TaskCreate is never hard-denied — downgrade to advisory
      const preview =
        (duplicateOutcome as { systemMessage?: string }).systemMessage ??
        "Duplicate subject — consider using a unique subject."
      return preToolUseAllowWithContext(preview, preview)
    }

    const result = detect(subject)
    if (!result.matched) return preToolUseAllow()

    // Severe matches (many-comma step chains) never earn the buffer exemption.
    if (!result.severe && (await sessionHasHealthyPendingTaskBuffer(input))) {
      return allowCompoundSubjectWithBuffer()
    }

    // Advisory only — TaskCreate never blocks, it can only improve task state
    const msg = formatMessage(result)
    return preToolUseAllowWithContext(msg, msg)
  },
}

/**
 * Returns true when the session already has enough pending task buffer to
 * absorb a compound subject without losing planning fidelity.
 */
/**
 * Escape hatch shared by every task-state gate: a running skill owns its own ordered workflow, so a
 * state gate firing mid-skill blocks a step the skill itself prescribed. Stand down for the skill's
 * duration.
 *
 * This covers *state* gates only — counts, caps, rate limits, staleness. Integrity and validation
 * denials (task-file access, payload validation, duplicate/compound subjects, deferral framing,
 * deletion governance, pending-completion shortcuts) must keep blocking during a skill, which is why
 * each call site guards the individual gate rather than a shared entry point: `evaluateUpdatePlanGovernance`
 * and the native `TaskUpdate` path both run integrity checks around the state gates.
 */
async function skillOwnsWorkflow(
  input: Record<string, any>,
  cwd?: string | undefined
): Promise<boolean> {
  return await hasActiveSkillForHookPayload(input, cwd)
}

async function sessionHasHealthyPendingTaskBuffer(input: Record<string, any>): Promise<boolean> {
  try {
    const sessionId = resolveSafeSessionId(input?.session_id as string | undefined)
    if (!sessionId) return false
    const allTasks = overlayEventState(await readTasksForInput(input, sessionId), sessionId)
    return hasHealthyPendingTaskBuffer(allTasks)
  } catch {
    return false
  }
}

interface OpenTaskRecency {
  id: string
  status: string
  subject: string
  updatedAt?: string | null
  statusChangedAt?: string | null
  startedAt?: number | null
  ownership?: string
}

export interface StaleOpenTaskPartition<T> {
  /** Stale, but recent enough to still be plausibly in flight — these block. */
  blocking: T[]
  /** Past the abandoned ceiling — reported for cleanup, never blocking. */
  abandoned: T[]
}

/**
 * Split open tasks by how long they have gone without an update.
 *
 * A record with no usable timestamp counts as fresh, so a malformed or legacy row
 * can never wedge task creation. A record past the abandoned ceiling also stops
 * blocking: the project store is shared, so an abandoned or foreign row would
 * otherwise deny every later session's first TaskCreate with no reachable remedy.
 */
export function partitionStaleOpenTasks<T extends OpenTaskRecency>(
  allTasks: readonly T[],
  nowMs: number = Date.now(),
  limitMs: number = OPEN_TASK_UPDATE_RECENCY_LIMIT_MS,
  ceilingMs: number = OPEN_TASK_ABANDONED_CEILING_MS
): StaleOpenTaskPartition<T> {
  const blocking: T[] = []
  const abandoned: T[] = []
  for (const task of allTasks) {
    if (!isIncompleteTaskStatus(task.status)) continue
    const lastUpdatedMs = getTaskLastUpdatedMs(task)
    if (lastUpdatedMs === null) continue
    const ageMs = nowMs - lastUpdatedMs
    if (ageMs > ceilingMs) abandoned.push(task)
    else if (ageMs > limitMs) blocking.push(task)
  }
  return { blocking, abandoned }
}

/** Open tasks stale enough to block task creation. */
export function findStaleOpenTasks<T extends OpenTaskRecency>(
  allTasks: readonly T[],
  nowMs: number = Date.now(),
  limitMs: number = OPEN_TASK_UPDATE_RECENCY_LIMIT_MS,
  ceilingMs: number = OPEN_TASK_ABANDONED_CEILING_MS
): T[] {
  return partitionStaleOpenTasks(allTasks, nowMs, limitMs, ceilingMs).blocking
}

/**
 * Distinctive phrase from this gate's deny message, used to attribute a denial to
 * this gate rather than to any other governance block. `staleGateMessageIsDetectable`
 * in the dispatch tests asserts the builder and this pattern stay in step, so the
 * two cannot drift apart silently.
 */
export const STALE_GATE_DENY_RE = /not been updated in over \d+ minutes/i

/**
 * Denials of *this* gate in the trailing tool window.
 *
 * Counting attempts instead treats a planning burst — several `TaskCreate` calls in
 * a row, all of which succeeded — as evidence of a wedge, and releases the gate on
 * the first genuinely stale task. Only a call whose recorded result was an error
 * carrying this gate's message proves the agent was actually blocked and retried.
 */
export function countRecentStaleGateDenials(
  outcomes: readonly ToolCallOutcome[],
  windowSize: number = OPEN_TASK_GATE_RELEASE_WINDOW
): number {
  return outcomes
    .slice(-Math.max(0, windowSize))
    .filter(
      (outcome) => isTaskCreateTool(outcome.name) && STALE_GATE_DENY_RE.test(outcome.resultText)
    ).length
}

/** Transcript-derived denial count; 0 when no transcript is reachable, so the gate keeps enforcing. */
async function readStaleGateDenialCount(input: Record<string, any>): Promise<number> {
  const transcriptPath = typeof input?.transcript_path === "string" ? input.transcript_path : ""
  const lines = await resolveSessionLines(input, transcriptPath)
  if (!lines || lines.length === 0) return 0
  return countRecentStaleGateDenials(collectToolCallOutcomes(lines))
}

function formatTaskAges(tasks: readonly OpenTaskRecency[], nowMs: number): string {
  return tasks
    .map(
      (task) =>
        `  • #${task.id} (${task.status}): ${task.subject}${taskOwnershipSuffix(task)} — last updated ` +
        `${formatDuration(Math.max(0, nowMs - (getTaskLastUpdatedMs(task) ?? nowMs)))} ago`
    )
    .join("\n")
}

function formatAbandonedNote(abandoned: readonly OpenTaskRecency[], nowMs: number): string {
  if (abandoned.length === 0) return ""
  const noun = abandoned.length === 1 ? "task is" : "tasks are"
  return (
    `\n\n${abandoned.length} open ${noun} past the ${Math.round(OPEN_TASK_ABANDONED_CEILING_MS / 60_000)}-minute ` +
    `abandoned ceiling and no longer blocking, but still in the queue:\n${formatTaskAges(abandoned, nowMs)}\n` +
    TASK_QUEUE_RECOVERY
  )
}

export function buildStaleOpenTaskMessage(
  staleTasks: readonly OpenTaskRecency[],
  nowMs: number = Date.now(),
  abandoned: readonly OpenTaskRecency[] = []
): string {
  const noun = staleTasks.length === 1 ? "task has" : "tasks have"
  return (
    `${staleTasks.length} open ${noun} not been updated in over ` +
    `${Math.round(OPEN_TASK_UPDATE_RECENCY_LIMIT_MS / 60_000)} minutes:\n${formatTaskAges(staleTasks, nowMs)}\n\n` +
    "Bring owned work current with TaskUpdate before creating another task — record progress in " +
    "`description`. " +
    TASK_QUEUE_RECOVERY +
    " " +
    "Then retry this TaskCreate." +
    formatAbandonedNote(abandoned, nowMs) +
    "\n\nIf this gate is wrong about the work in hand, say so and it stands down for " +
    `${Math.round(USER_MESSAGE_GRACE_MS / 60_000)} minutes.`
  )
}

export function buildStaleGateReleaseMessage(
  staleTasks: readonly OpenTaskRecency[],
  denials: number,
  nowMs: number = Date.now()
): string {
  return (
    `Task-recency gate released after blocking ${denials} creation attempts — it was denying without ` +
    `producing progress, so it is standing down for this call rather than wedging the workflow.\n` +
    `${staleTasks.length} open task(s) are still stale:\n${formatTaskAges(staleTasks, nowMs)}\n\n` +
    "Reconcile them with TaskUpdate — if a plain update is not clearing this, the queue and the " +
    "gate disagree about what is open, which is worth reporting."
  )
}

/**
 * State gate: block new task creation while the existing open queue has gone
 * stale. Stands down during a skill-owned workflow, like the other state gates,
 * and releases after repeated attempts so it can never permanently wedge a
 * workflow whose remedy it cannot see.
 */
async function checkOpenTaskUpdateRecency(
  input: Record<string, any>
): Promise<SwizHookOutput | null> {
  try {
    const sessionId = resolveSafeSessionId(input?.session_id as string | undefined)
    if (!sessionId) return null
    if (await skillOwnsWorkflow(input, input?.cwd as string | undefined)) return null

    const allTasks = overlayEventState(await readTasksForInput(input, sessionId), sessionId)
    const nowMs = Date.now()
    const partitioned = partitionStaleOpenTasks(
      allTasks as unknown as Array<OpenTaskRecency & { storeKey?: TaskStoreKey }>,
      nowMs
    )
    // Only this session's rows can block: demanding a note on another session's row is what
    // kept dead rows renewed. Foreign stale rows are still reported for cleanup.
    const blocking = await ownedBySession(partitioned.blocking, {
      sessionId,
      transcriptPath: input?.transcript_path as string | undefined,
    })
    const abandoned = [
      ...partitioned.abandoned,
      ...partitioned.blocking.filter((task) => !blocking.includes(task)),
    ]
    if (blocking.length === 0) return null

    const denials = await readStaleGateDenialCount(input)
    if (denials >= OPEN_TASK_GATE_RELEASE_ATTEMPTS) {
      const note = buildStaleGateReleaseMessage(blocking, denials, nowMs)
      return preToolUseAllowWithContext(note, note)
    }

    return preToolUseDeny(buildStaleOpenTaskMessage(blocking, nowMs, abandoned))
  } catch {
    // Fail open — a read failure must never wedge task creation.
    return null
  }
}

function allowCompoundSubjectWithBuffer(): SwizHookOutput {
  const note =
    "Compound subject allowed: session already has a healthy pending task buffer (≥2 pending tasks). " +
    "Consider splitting follow-up work into focused tasks anyway."
  return preToolUseAllowWithContext(note, note)
}

// ═══════════════════════════════════════════════════════════════════════════
// § 3. Task Requirement Enforcement (Edit/Write/Bash)
// ═══════════════════════════════════════════════════════════════════════════

async function denyAutoSteerOrBlock(
  sessionId: string,
  cwd: string | undefined,
  reason: string
): Promise<SwizHookOutput> {
  if (sessionId) {
    if (await scheduleAutoSteer(sessionId, reason, undefined, cwd)) {
      return preToolUseAllow("")
    }
  }
  return preToolUseDeny(reason)
}

import {
  OPEN_TASK_ABANDONED_CEILING_MS,
  OPEN_TASK_GATE_RELEASE_ATTEMPTS,
  OPEN_TASK_GATE_RELEASE_WINDOW,
  OPEN_TASK_UPDATE_RECENCY_LIMIT_MS,
  TASK_STALENESS_ENFORCEMENT_THRESHOLD as STALENESS_THRESHOLD,
} from "../src/tasks/task-governance-constants.ts"

export {
  OPEN_TASK_ABANDONED_CEILING_MS,
  OPEN_TASK_GATE_RELEASE_ATTEMPTS,
  OPEN_TASK_GATE_RELEASE_WINDOW,
  OPEN_TASK_UPDATE_RECENCY_LIMIT_MS,
}

const LARGE_CONTENT_LINE_THRESHOLD = 10
const IN_PROGRESS_CAP = MAX_IN_PROGRESS_TASKS_PER_PROJECT
/**
 * The WIP limit admits `cap` in_progress tasks, so only a queue above it blocks ordinary work.
 * Blocking at exactly `cap` refused Bash in a state the limit itself permits, while the denial
 * asked the agent to get back to the count it already had (#930).
 */
function exceedsInProgressCap(inProgressCount: number, cap = IN_PROGRESS_CAP): boolean {
  return inProgressCount > cap
}
export function getInProgressCap(): number {
  return IN_PROGRESS_CAP
}

const MEMORY_MARKDOWN_RE = /\.(md|json)$/i

/**
 * Heuristic patterns that indicate intent to merge directly to the default branch,
 * which contradicts the strict-no-direct-main PR-based workflow.
 */
export const DIRECT_MERGE_INTENT_RE =
  /\bmerge\s+pr\b|\bmerge\s+(?:to|into)\s+(?:main|master)\b|\brebase\s+and\s+merge\b|\bmerge\s+branch\s+(?:to|into)\s+(?:main|master)\b|\bsquash\s+and\s+merge\b|\bmerge\s+directly\b/i

/**
 * Detect whether an Edit/Write payload carries substantial content (10+ lines).
 * Blocking a large payload throws away expensive work — better to let it through
 * and rely on post-tool advisory for stale-task guidance.
 */
export function isLargeContentPayload(input: Record<string, any>): boolean {
  const toolInput = input?.tool_input as Record<string, any> | undefined
  const content = ((toolInput?.new_string ?? toolInput?.content) as string) ?? ""
  return content.split("\n").length >= LARGE_CONTENT_LINE_THRESHOLD
}

async function isTaskEnforcementProject(input: Record<string, any>, cwd: string): Promise<boolean> {
  if (!(await isGitRepoForHookPayload(input, cwd))) return false
  return await hasFileInTree(cwd, "CLAUDE.md")
}

function isBlockedTool(toolName: string): boolean {
  return isShellTool(toolName) || isEditTool(toolName) || isWriteTool(toolName)
}

function isTaskRecoveryCall(input: Record<string, any>, toolName: string): boolean {
  if (!isShellTool(toolName)) return false
  const command = String((input.tool_input as Record<string, any> | undefined)?.command ?? "")
  return isTaskRecoveryShellCommand(command)
}

/** Reading is how an agent decides what to plan, so it never waits on a task buffer (#957). */
function isReadOnlyInspectionCall(input: Record<string, any>, toolName: string): boolean {
  if (!isShellTool(toolName)) return false
  const command = String((input.tool_input as Record<string, any> | undefined)?.command ?? "")
  return isReadOnlyInspectionCommand(command)
}

function isMemoryMarkdownEdit(input: Record<string, any>, toolName: string): boolean {
  if (!isEditTool(toolName) && !isWriteTool(toolName)) return false
  const filePath = String((input.tool_input as Record<string, any> | undefined)?.file_path ?? "")
  return MEMORY_MARKDOWN_RE.test(filePath)
}

/** Layer 1 of the task-file block chain — Edit/Write path guard. See `src/tasks/task-cli-governance.ts` for the two-layer pattern. */
function isBlockedTaskFilesEdit(input: Record<string, any>, toolName: string): boolean {
  if (!isEditTool(toolName) && !isWriteTool(toolName)) return false
  const filePath = String((input.tool_input as Record<string, any> | undefined)?.file_path ?? "")
  return isBlockedTaskFilePath(filePath)
}

function evaluateTaskFileAccess(
  input: Record<string, any>,
  toolName: string,
  sessionId?: string
): SwizHookOutput | null {
  if (!isBlockedTool(toolName)) return null
  if (isBlockedTaskFilesEdit(input, toolName)) {
    const filePath = String((input.tool_input as Record<string, any> | undefined)?.file_path ?? "")
    return preToolUseDenyTaskFileAccess(SWIZ_TASKS_FILES_DENY_MESSAGE, {
      toolName,
      blockedPath: filePath,
      sessionId,
    })
  }

  const command = String((input.tool_input as Record<string, any> | undefined)?.command ?? "")
  if (!isBlockedSwizTaskFilesCommand(command)) return null
  return preToolUseDenyTaskFileAccess(SWIZ_TASKS_FILES_DENY_MESSAGE, {
    toolName,
    blockedPath: command,
    sessionId,
  })
}

function buildIncompleteTaskSummary(
  allTasks: Array<{ id: string; status: string; subject: string; ownership?: string }>
): {
  incompleteTasks: Array<{ id: string; status: string; subject: string }>
  inProgressTasks: Array<{ id: string; status: string; subject: string }>
  pendingTasks: Array<{ id: string; status: string; subject: string }>
  allTasksDone: boolean
  incompleteTaskList: string
} {
  const incompleteTasks = allTasks.filter((task) => isIncompleteTaskStatus(task.status))
  const inProgressTasks = incompleteTasks.filter((task) => task.status === "in_progress")
  const pendingTasks = incompleteTasks.filter((task) => task.status === "pending")
  const allTasksDone =
    allTasks.length > 0 && allTasks.every((task) => isTerminalTaskStatus(task.status))
  const incompleteTaskList = incompleteTasks
    .map((task) => `  • #${task.id} (${task.status}): ${task.subject}`)
    .join("\n")

  return { incompleteTasks, inProgressTasks, pendingTasks, allTasksDone, incompleteTaskList }
}

function buildSlowTaskWarning(
  allTasks: Array<{
    id: string
    status: string
    subject: string
    startedAt?: number | null
    statusChangedAt?: string
    elapsedMs?: number
  }>,
  thresholdMinutes: number
): string | null {
  const thresholdMs = thresholdMinutes * 60_000
  const warnings = allTasks
    .filter((task) => task.status === "in_progress")
    .map((task) => {
      const durationMs = getTaskCurrentDurationMs(task)
      if (durationMs <= thresholdMs) return null
      return (
        `Task #${task.id} has been in_progress for ${formatDuration(durationMs)} ` +
        `(${task.subject}) — consider backgrounding or switching approach.`
      )
    })
    .filter((warning): warning is string => Boolean(warning))

  if (warnings.length === 0) return null
  return warnings.join("\n")
}

function checkNoTasks(
  toolName: string,
  thresholds: GovernanceThresholds
): (
  allTasks: Array<{ id: string; status: string; subject: string }>
) => SwizHookOutput | undefined {
  return (allTasks) => {
    if (allTasks.length !== 0) return undefined
    return preToolUseDeny(buildTaskGovernanceMessage({ kind: "no-tasks", toolName, thresholds }))
  }
}

function checkTaskMinimums(
  toolName: string,
  summary: ReturnType<typeof buildIncompleteTaskSummary>,
  thresholds: GovernanceThresholds
): SwizHookOutput | undefined {
  const { incompleteTasks, inProgressTasks, pendingTasks, allTasksDone, incompleteTaskList } =
    summary
  if (allTasksDone) {
    return preToolUseDeny(
      buildTaskGovernanceMessage({ kind: "all-tasks-completed", toolName, thresholds })
    )
  }
  if (
    incompleteTasks.length >= thresholds.minIncomplete &&
    inProgressTasks.length >= thresholds.minInProgress &&
    pendingTasks.length >= thresholds.minPending
  )
    return undefined

  return preToolUseDeny(
    buildTaskGovernanceMessage({
      kind: "missing-task-minimums",
      toolName,
      incompleteTaskList,
      thresholds,
    })
  )
}

async function checkInProgressCap(
  toolName: string,
  sessionId: string,
  cwd: string | undefined,
  allTasks: Array<LongRunningTaskLike & { ownership?: string; storeKey?: TaskStoreKey }>,
  transcriptPath?: string
): Promise<SwizHookOutput | undefined> {
  const inProgressTasks = allTasks.filter((t) => t.status === "in_progress")
  if (!exceedsInProgressCap(inProgressTasks.length)) {
    return await checkLongRunningActiveTasks(toolName, allTasks, { sessionId, transcriptPath })
  }
  const taskList =
    inProgressTasks.map((t) => `  • #${t.id}: ${t.subject}${taskOwnershipSuffix(t)}`).join("\n") +
    `\n${TASK_QUEUE_RECOVERY}`
  return await denyAutoSteerOrBlock(
    sessionId,
    cwd,
    buildTaskGovernanceMessage({
      kind: "too-many-in-progress",
      toolName,
      inProgressCount: inProgressTasks.length,
      cap: getInProgressCap(),
      taskList,
    })
  )
}

export const LONG_RUNNING_ACTIVE_TASK_MS = 60 * 60_000

type LongRunningTaskLike = SlowTaskEntry & { updatedAt?: string }

/**
 * An in_progress task started over an hour ago no longer describes the work in flight unless it was
 * refreshed since. A TaskUpdate stamps `updatedAt`, so refreshing within the last hour releases it.
 */
export function findLongRunningActiveTasks<T extends LongRunningTaskLike>(
  allTasks: readonly T[],
  nowMs = Date.now()
): T[] {
  return allTasks.filter((task) => {
    if (task.status !== "in_progress") return false
    if (getTaskCurrentDurationMs(task, nowMs) <= LONG_RUNNING_ACTIVE_TASK_MS) return false
    const lastUpdatedMs = getTaskLastUpdatedMs(task)
    return lastUpdatedMs === null || nowMs - lastUpdatedMs > LONG_RUNNING_ACTIVE_TASK_MS
  })
}

interface TaskOwnerContext {
  sessionId: string
  transcriptPath?: string
}

/**
 * Keep only the rows the current session owns. The refresh gate exists to keep a
 * session's own active work honest; demanding a refresh of another session's row
 * made every onlooker re-note it hourly, which kept dead rows alive forever.
 */
async function ownedBySession<T extends { id: string; storeKey?: TaskStoreKey }>(
  tasks: readonly T[],
  owner: TaskOwnerContext
): Promise<T[]> {
  const needsTranscript = tasks.some((task) => task.storeKey?.kind === "project")
  const ownedIds = needsTranscript
    ? await readSessionOwnedTaskIds(owner.transcriptPath)
    : new Set<string>()
  return tasks.filter((task) => isTaskOwnedBySession(task, owner.sessionId, ownedIds))
}

async function checkLongRunningActiveTasks(
  toolName: string,
  allTasks: readonly (LongRunningTaskLike & { storeKey?: TaskStoreKey })[],
  owner?: TaskOwnerContext
): Promise<SwizHookOutput | undefined> {
  if (!isShellTool(toolName)) return undefined
  const nowMs = Date.now()
  const longRunning = findLongRunningActiveTasks(allTasks, nowMs)
  if (longRunning.length === 0) return undefined
  const stale = owner ? await ownedBySession(longRunning, owner) : longRunning
  if (stale.length === 0) return undefined
  const list = stale
    .map(
      (t) =>
        `  • #${t.id}: ${t.subject} (in_progress for ${formatDuration(getTaskCurrentDurationMs(t, nowMs))})`
    )
    .join("\n")
  return preToolUseDeny(
    `Active tasks have been in_progress for over 1 hour without a refresh — refresh them before ${toolName} can continue.\n\n` +
      `${list}\n\n` +
      `Use ${taskUpdateToolName()} on each task: complete it with evidence if the work is done, ` +
      `cancel it if it is stale, or update its description with current progress if it is still real work.`
  )
}

async function checkDirectMergeIntent(
  toolName: string,
  sessionId: string,
  cwd: string | undefined,
  incompleteTasks: Array<{ id: string; status: string; subject: string }>
): Promise<SwizHookOutput | undefined> {
  const mergePrTasks = incompleteTasks.filter((t) => DIRECT_MERGE_INTENT_RE.test(t.subject))
  if (mergePrTasks.length === 0) return undefined
  try {
    const settings = await readSwizSettings({ strict: true })
    if (!settings.strictNoDirectMain) return undefined
    const taskList = mergePrTasks.map((t) => `  • #${t.id} (${t.status}): ${t.subject}`).join("\n")
    return await denyAutoSteerOrBlock(
      sessionId,
      cwd,
      buildTaskGovernanceMessage({ kind: "direct-merge-intent", toolName, taskList })
    )
  } catch {
    return undefined
  }
}

interface CheckTaskStalenessOpts {
  toolName: string
  input: Record<string, any>
  transcriptPath: string
  allTasks: Array<{ id: string; status: string; subject: string }>
  activeTasks: string[]
  allTasksDone: boolean
  cwd: string
  sessionId: string
}

function shouldSkipStalenessCheck(opts: {
  transcriptPath: string
  lastTaskIndex: number
  allTasksDone: boolean
  callsSinceTask: number
  toolName: string
  input: Record<string, any>
  hasInProgressTask: boolean
}): boolean {
  if (!opts.transcriptPath) return true
  if (opts.lastTaskIndex < 0 || opts.allTasksDone) return true
  if (opts.callsSinceTask < STALENESS_THRESHOLD) return true
  if (opts.hasInProgressTask) return true
  return (
    (isEditTool(opts.toolName) || isWriteTool(opts.toolName)) && isLargeContentPayload(opts.input)
  )
}

async function checkTaskStaleness(
  opts: CheckTaskStalenessOpts
): Promise<SwizHookOutput | undefined> {
  const { toolName, input, transcriptPath, allTasks, activeTasks, allTasksDone, cwd, sessionId } =
    opts
  const { lastTaskToolCallIndex, callsSinceLastTaskTool } =
    await getCurrentSessionTaskToolStats(input)

  const hasInProgressTask = allTasks.some((t) => t.status === "in_progress")
  if (
    shouldSkipStalenessCheck({
      transcriptPath,
      lastTaskIndex: lastTaskToolCallIndex,
      allTasksDone,
      callsSinceTask: callsSinceLastTaskTool,
      toolName,
      input,
      hasInProgressTask,
    })
  )
    return undefined

  const taskList = formatTaskSubjectsForDisplay(allTasks, activeTasks)
  const projectState = await readProjectState(cwd).catch(() => null)
  const stateStep = projectState
    ? `Check project state (\`swiz state show\`): currently \`${projectState}\`. Run \`swiz state set <state>\` if the work phase has changed.`
    : `Set a project state to reflect the current phase: \`swiz state set <state>\` (\`swiz state list\` for options).`
  const staleTaskSteps: (string | string[])[] = [
    "Update existing tasks to reflect current reality:",
    [
      `Use ${taskUpdateToolName()} to update in-progress tasks with the latest progress.`,
      "Record completed work only when there is concrete evidence.",
      "Ensure the current work has an in_progress task with a clear description.",
    ],
    `Use ${taskCreateToolName()} to create at least one further task for the next concrete step based on the work underway.`,
    stateStep,
  ]
  const stalePlanSteps: (string | string[])[] = agentDefinitelySupportsTaskList(
    detectCurrentAgentFromHookPayload(input)
  )
    ? [TASKLIST_STABILITY_STEP, ...staleTaskSteps, TASKLIST_CONFIRM_STEP]
    : staleTaskSteps
  const sid = (input as Record<string, any>).session_id as string | undefined
  if (sid) await mergeActionPlanIntoTasks(staleTaskSteps, sid, cwd)
  return await denyAutoSteerOrBlock(
    sessionId,
    cwd,
    taskGovernanceMessage(input, {
      kind: "stale-tasks",
      callsSinceLastTaskTool,
      toolName,
      taskList,
      planSteps: stalePlanSteps,
    })
  )
}

async function checkCanonicalTaskListSync(
  toolName: string,
  sessionId: string,
  input: Record<string, any>
): Promise<SwizHookOutput | undefined> {
  // Provider-prefixed creations count here: an agent whose only task tools are MCP is doing task
  // work when it calls `mcp__swiz__TaskCreate`, and excluding it made the sync gate fire on the
  // very call that satisfies it.
  if (isAnyProviderTaskListTool(toolName) || isAnyProviderTaskCreateTool(toolName)) {
    return undefined
  }
  if (!agentHasTaskListToolForHookPayload(input)) return undefined
  if (isFileEditTool(toolName)) return undefined

  const lastSyncAtMs = await readCanonicalTaskListSyncAtMs(sessionId)
  const ageMs = lastSyncAtMs === null ? null : Date.now() - lastSyncAtMs
  if (ageMs !== null && ageMs <= CANONICAL_TASKLIST_SYNC_MAX_AGE_MS) {
    return undefined
  }

  // Sentinel missing or stale — check transcript evidence before denying. The
  // sentinel's only writer is the PostToolUse TaskList sync hook; when that
  // event does not dispatch for the current agent, denying on the absent
  // sentinel turns the "Run TaskList now" remediation into an unsatisfiable
  // retry loop. A TaskList call visible in the recent transcript window is
  // direct evidence the sync happened, so accept it and self-heal the sentinel.
  if (await hasRecentTaskListEvidence(input)) {
    await writeCanonicalTaskListSyncSentinel(sessionId)
    return undefined
  }

  return preToolUseDeny(
    taskGovernanceMessage(input, {
      kind: "canonical-tasklist-stale",
      toolName,
      lastSyncAgeMs: ageMs,
    })
  )
}

export const TASK_TOOLS_UNREACHABLE_NOTE =
  "Task gates released: the most recent task-tool call in this session failed because the tool " +
  "is unavailable (its server is disconnected or the tool is missing), so the task update these " +
  "gates ask for cannot be made right now. They are standing down rather than blocking every " +
  "command. Reconnect the task tools (for example the swiz MCP server) to restore task tracking."

/** Any provider's task tool: `TaskList`, `mcp__swiz__TaskUpdate`, … */
const ANY_TASK_TOOL_RE = /(?:^|__)Task(?:List|Create|Update|Get)$/
/**
 * Result text of a call that never reached a task tool. A gate denial is deliberately not
 * matched: being told "no" by governance is not evidence that the tools are unreachable.
 */
export const TASK_TOOL_UNAVAILABLE_RE =
  /No such tool available|MCP server\b.{0,80}\bdisconnected|Connection closed|tool\b.{0,40}\bnot (?:available|found)/i

/**
 * True when the remedy every task gate prescribes was just tried and could not run: the most
 * recent task-tool call in the trailing window failed with a tool-unavailable error. A later
 * successful task call clears it, and a session that never attempted a task tool is not
 * released — ignoring a gate is not the same as being unable to satisfy it.
 */
export function taskToolsUnreachable(
  outcomes: readonly ToolCallOutcome[],
  windowSize: number = OPEN_TASK_GATE_RELEASE_WINDOW
): boolean {
  const lastTaskCall = outcomes
    .slice(-Math.max(0, windowSize))
    .filter((outcome) => ANY_TASK_TOOL_RE.test(outcome.name))
    .at(-1)
  return (
    lastTaskCall !== undefined &&
    !lastTaskCall.success &&
    TASK_TOOL_UNAVAILABLE_RE.test(lastTaskCall.resultText)
  )
}

/** Transcript-derived; false when no transcript is reachable, so the gates keep enforcing. */
async function taskToolsUnreachableRecently(input: Record<string, any>): Promise<boolean> {
  try {
    const transcriptPath = typeof input?.transcript_path === "string" ? input.transcript_path : ""
    const lines = await resolveSessionLines(input, transcriptPath)
    if (!lines || lines.length === 0) return false
    return taskToolsUnreachable(collectToolCallOutcomes(lines))
  } catch {
    return false
  }
}

function isPreToolUseDenial(outcome: SwizHookOutput): boolean {
  const specific = (outcome as Record<string, any> | undefined)?.hookSpecificOutput
  return specific?.permissionDecision === "deny"
}

async function hasRecentTaskListEvidence(input: Record<string, any>): Promise<boolean> {
  try {
    const recentTools = await getRecentlyUsedToolsForCurrentSession(input)
    // Accept MCP task listings too: when the native TaskList is missing from the session, an MCP
    // listing is the only sync the agent can perform, and refusing it makes the "Run TaskList now"
    // remediation unsatisfiable — the retry loop this function exists to prevent.
    return recentTools.some((name) => isAnyProviderTaskListTool(name))
  } catch {
    // Transcript unavailable — the caller falls through to the deny.
    return false
  }
}

interface SlowTaskEntry {
  id: string
  status: string
  subject: string
  startedAt?: number | null
  statusChangedAt?: string
  elapsedMs?: number
}

async function emitSlowTaskWarning(
  allTasks: SlowTaskEntry[],
  sessionId: string,
  cwd: string
): Promise<SwizHookOutput | undefined> {
  try {
    const [settings, projectSettings] = await Promise.all([
      readSwizSettings({ strict: true }),
      readProjectSettings(cwd, { strict: true }),
    ])
    const effectiveSettings = getEffectiveSwizSettings(settings, sessionId, projectSettings)
    const slowTaskWarning = buildSlowTaskWarning(
      allTasks,
      effectiveSettings.taskDurationWarningMinutes
    )
    if (slowTaskWarning) {
      return preToolUseAllowWithContext(slowTaskWarning, slowTaskWarning)
    }
  } catch {
    // Settings lookup failures should never block or crash the tool call.
  }
  return undefined
}

interface ParsedInput {
  input: Record<string, any>
  toolName: string
  sessionId: string
  transcriptPath: string
  cwd: string
}

function isExemptToolCall(input: Record<string, any>, toolName: string): boolean {
  return isMemoryMarkdownEdit(input, toolName)
}

function validateGuardConditions(
  sessionId: string | null | undefined,
  toolName: string,
  input: Record<string, any>
): boolean {
  if (!sessionId || !isBlockedTool(toolName) || !getHomeDirOrNull()) return false
  if (isCodexTaskGovernanceExempt(input)) return false
  if (!agentHasTaskToolsForHookPayload(input)) return false
  return !isExemptToolCall(input, toolName)
}

function applySyncGuards(input: Record<string, any>): ParsedInput | null {
  const toolName: string = (input?.tool_name as string) ?? ""
  const sessionId = resolveSafeSessionId(input?.session_id as string | undefined)
  const transcriptPath: string = (input?.transcript_path as string) ?? ""
  const cwd: string = (input?.cwd as string) ?? process.cwd()

  if (!validateGuardConditions(sessionId, toolName, input)) return null

  return { input, toolName, sessionId: sessionId as string, transcriptPath, cwd }
}

async function tryParseAndGuard(input: Record<string, any>): Promise<ParsedInput | null> {
  const parsed = applySyncGuards(input)
  if (!parsed) return null
  if (!(await isTaskEnforcementProject(input, parsed.cwd))) return null
  return parsed
}

interface TaskDeletionContext {
  taskBeingDeleted: { id: string; status: string; subject: string } | undefined
  taskId: string
  toolName: string
  incompleteTasks: Array<{ id: string; status: string; subject: string }>
  pendingTasks: Array<{ id: string; status: string; subject: string }>
  thresholds: GovernanceThresholds
}

function checkTaskDeletionGovernance(ctx: TaskDeletionContext): SwizHookOutput | undefined {
  if (!ctx.taskBeingDeleted || !isIncompleteTaskStatus(ctx.taskBeingDeleted.status)) {
    return undefined
  }

  const incompleteAfterDelete = ctx.incompleteTasks.length - 1
  const isPendingTask = ctx.taskBeingDeleted.status === "pending"
  const pendingAfterDelete = isPendingTask ? ctx.pendingTasks.length - 1 : ctx.pendingTasks.length

  if (
    incompleteAfterDelete >= ctx.thresholds.minIncomplete &&
    pendingAfterDelete >= ctx.thresholds.minPending
  ) {
    return undefined
  }

  return preToolUseDeny(
    buildTaskGovernanceMessage({
      kind: "task-deletion-threshold",
      taskId: ctx.taskId,
      toolName: ctx.toolName,
    })
  )
}

function checkTaskDeletion(
  toolName: string,
  allTasks: Array<{ id: string; status: string; subject: string }>,
  thresholds: GovernanceThresholds,
  input: Record<string, any>
): SwizHookOutput | undefined {
  if (toolName !== "TaskUpdate") return undefined
  const toolInput = input?.tool_input as Record<string, any> | undefined
  if (toolInput?.status !== "deleted") return undefined

  const taskId = String(toolInput?.taskId ?? "")
  if (!taskId) return undefined

  const incompleteTasks = allTasks.filter((t) => isIncompleteTaskStatus(t.status))
  const pendingTasks = incompleteTasks.filter((t) => t.status === "pending")
  const taskBeingDeleted = allTasks.find((t) => t.id === taskId)

  return checkTaskDeletionGovernance({
    taskBeingDeleted,
    taskId,
    toolName,
    incompleteTasks,
    pendingTasks,
    thresholds,
  })
}

const PENDING_TASK_OVERFLOW_LIMIT = 20

/**
 * The gate's one predicate is the pending count against PENDING_TASK_OVERFLOW_LIMIT, so the denial
 * carries that measurement and whose tasks it counted. Without them the copy could only guess at a
 * cause, and a sync-only remedy sent agents cancelling real work (#929).
 */
function checkPendingOverflowGate(
  input: Record<string, any>,
  toolName: string,
  sessionId: string,
  allTasks: Array<{ id: string; status: string; subject: string; storeKey?: TaskStoreKey }>
): SwizHookOutput | undefined {
  if (isTaskListTool(toolName)) return undefined
  const pendingCount = allTasks.filter((t) => t.status === "pending").length
  if (pendingCount <= PENDING_TASK_OVERFLOW_LIMIT) return undefined

  return preToolUseDeny(
    taskGovernanceMessage(input, {
      kind: "pending-overflow",
      toolName,
      pendingCount,
      limit: PENDING_TASK_OVERFLOW_LIMIT,
      scope: countPendingByScope(allTasks, sessionId),
    })
  )
}

function buildDuplicateSubjectStateBlock(
  toolName: string,
  groups: ReturnType<typeof findDuplicateSubjectGroups>
): SwizHookOutput {
  return preToolUseDeny(
    buildTaskGovernanceMessage({ kind: "duplicate-subject-state", toolName, groups })
  )
}

function buildTaskCreateDuplicateSubjectBlock(
  subject: string,
  collision: TaskSubjectEntry
): SwizHookOutput {
  return preToolUseDeny(
    buildTaskGovernanceMessage({
      kind: "duplicate-subject-create",
      subject,
      collisionId: collision.id,
    })
  )
}

function buildTaskUpdateDuplicateSubjectBlock(
  taskId: string,
  groups: ReturnType<typeof findDuplicateSubjectGroups>
): SwizHookOutput {
  return preToolUseDeny(
    buildTaskGovernanceMessage({ kind: "duplicate-subject-update", taskId, groups })
  )
}

function checkDuplicateSubjectResolution(
  toolName: string,
  input: Record<string, any>,
  allTasks: ReadonlyArray<TaskSubjectEntry>
): SwizHookOutput | undefined {
  const groups = findDuplicateSubjectGroups(allTasks)
  if (groups.length === 0 || isTaskListTool(toolName)) return undefined

  if (toolName === "TaskUpdate" && taskUpdateImprovesDuplicateState(input, allTasks, groups)) {
    return undefined
  }

  return buildDuplicateSubjectStateBlock(toolName, groups)
}

function taskUpdateImprovesDuplicateState(
  input: Record<string, any>,
  allTasks: ReadonlyArray<TaskSubjectEntry>,
  groups: ReturnType<typeof findDuplicateSubjectGroups>
): boolean {
  const toolInput = (input.tool_input ?? {}) as Record<string, any>
  const taskId = String(toolInput.taskId ?? "")
  const preview = applyTaskUpdatePreview(allTasks, taskId, {
    status: toolInput.status ? String(toolInput.status) : undefined,
    subject: typeof toolInput.subject === "string" ? toolInput.subject : undefined,
  })
  const afterGroups = findDuplicateSubjectGroups(preview)
  if (afterGroups.length === 0) return true
  if (!taskIdIsInDuplicateGroups(taskId, groups)) return false
  return duplicateSubjectSeverity(afterGroups) < duplicateSubjectSeverity(groups)
}

async function readTaskSubjectEntries(
  input: Record<string, any>,
  sessionId: string
): Promise<TaskSubjectEntry[]> {
  return overlayEventState(await readTasksForInput(input, sessionId), sessionId)
}

async function checkTaskCreateSubjectGovernance(
  input: Record<string, any>,
  subject: string
): Promise<SwizHookOutput | undefined> {
  const sessionId = resolveSafeSessionId(input.session_id as string | undefined)
  if (!sessionId) return undefined

  const allTasks = await readTaskSubjectEntries(input, sessionId)
  const duplicateState = checkDuplicateSubjectResolution(
    String(input.tool_name ?? "TaskCreate"),
    input,
    allTasks
  )
  if (duplicateState) return duplicateState

  const collision = findDuplicateSubjectCollision(subject, allTasks)
  if (!collision) return undefined
  return buildTaskCreateDuplicateSubjectBlock(subject, collision)
}

async function checkTaskUpdateSubjectGovernance(
  input: Record<string, any>,
  sessionId: string
): Promise<SwizHookOutput | undefined> {
  const allTasks = await readTaskSubjectEntries(input, sessionId)
  const duplicateState = checkDuplicateSubjectResolution("TaskUpdate", input, allTasks)
  if (duplicateState) return duplicateState

  const toolInput = (input.tool_input ?? {}) as Record<string, any>
  if (typeof toolInput.subject !== "string") return undefined
  const taskId = String(toolInput.taskId ?? "")
  if (!taskId) return undefined

  const preview = applyTaskUpdatePreview(allTasks, taskId, {
    status: toolInput.status ? String(toolInput.status) : undefined,
    subject: toolInput.subject,
  })
  const groups = findDuplicateSubjectGroups(preview)
  if (groups.length === 0) return undefined
  return buildTaskUpdateDuplicateSubjectBlock(taskId, groups)
}

interface TaskStateCheckContext extends ParsedInput {
  allTasks: Array<{ id: string; status: string; subject: string }>
  activeTasks: string[]
  thresholds: GovernanceThresholds
}

function checkReconciliationRequired(context: TaskStateCheckContext): SwizHookOutput | undefined {
  if (
    !needsReconciliation(context.sessionId) ||
    !isBlockedTool(context.toolName) ||
    isTaskListTool(context.toolName) ||
    !agentHasTaskListToolForHookPayload(context.input)
  ) {
    return undefined
  }
  return preToolUseDeny(
    taskGovernanceMessage(context.input, {
      kind: "reconciliation-required",
      toolName: context.toolName,
    })
  )
}

function runImmediateTaskStateChecks(context: TaskStateCheckContext): SwizHookOutput | undefined {
  const pendingOverflow = checkPendingOverflowGate(
    context.input,
    context.toolName,
    context.sessionId,
    context.allTasks
  )
  if (pendingOverflow) return pendingOverflow

  const deletion = checkTaskDeletion(
    context.toolName,
    context.allTasks,
    context.thresholds,
    context.input
  )
  if (deletion) return deletion

  const noTasks = checkNoTasks(context.toolName, context.thresholds)(context.allTasks)
  if (noTasks) return noTasks

  return checkTaskMinimums(
    context.toolName,
    buildIncompleteTaskSummary(context.allTasks),
    context.thresholds
  )
}

/**
 * A skill relaxes queue-shape pressure, but it never refreshes a task by running: an in_progress
 * task left untouched past the refresh window stays stale however long the skill runs, and
 * TaskUpdate stays reachable during it. So the refresh gate survives the stand-down.
 */
async function allowSkillWorkflow(context: TaskStateCheckContext): Promise<SwizHookOutput> {
  return (
    (await checkLongRunningActiveTasks(context.toolName, context.allTasks, {
      sessionId: context.sessionId,
      transcriptPath: context.transcriptPath,
    })) ?? preToolUseAllow()
  )
}

/**
 * Every denial from the checks below prescribes a task-tool call. When the task tools exist
 * but cannot be reached (their server disconnected mid-session), that remedy is impossible and
 * the denial would block Bash for the rest of the session. The transcript is only consulted
 * once a check has decided to deny, so the common path pays nothing for this.
 */
async function runTaskStateChecks(context: TaskStateCheckContext): Promise<SwizHookOutput> {
  const outcome = await runEnforcedTaskStateChecks(context)
  if (!isPreToolUseDenial(outcome)) return outcome
  if (!(await taskToolsUnreachableRecently(context.input))) return outcome
  return preToolUseAllowWithContext(TASK_TOOLS_UNREACHABLE_NOTE, TASK_TOOLS_UNREACHABLE_NOTE)
}

async function runEnforcedTaskStateChecks(context: TaskStateCheckContext): Promise<SwizHookOutput> {
  if (await nativeTaskToolsProvenAbsent(context.input)) return preToolUseAllow()

  // Escape hatch — see skillOwnsWorkflow.
  if (await skillOwnsWorkflow(context.input, context.cwd)) return await allowSkillWorkflow(context)

  const reconciliation = checkReconciliationRequired(context)
  if (reconciliation) return reconciliation

  const taskListSyncOutcome = await checkCanonicalTaskListSync(
    context.toolName,
    context.sessionId,
    context.input
  )
  if (taskListSyncOutcome) return taskListSyncOutcome

  const immediateOutcome = runImmediateTaskStateChecks(context)
  if (immediateOutcome) return immediateOutcome

  // Also refuses Bash while an in_progress task has run over an hour without a refresh.
  const capOutcome = await checkInProgressCap(
    context.toolName,
    context.sessionId,
    context.cwd,
    context.allTasks,
    context.transcriptPath
  )
  if (capOutcome) return capOutcome

  const summary = buildIncompleteTaskSummary(context.allTasks)
  const mergeOutcome = await checkDirectMergeIntent(
    context.toolName,
    context.sessionId,
    context.cwd,
    summary.incompleteTasks
  )
  if (mergeOutcome) return mergeOutcome

  const staleOutcome = await checkTaskStaleness({
    toolName: context.toolName,
    input: context.input,
    transcriptPath: context.transcriptPath,
    allTasks: context.allTasks,
    activeTasks: context.activeTasks,
    allTasksDone: summary.allTasksDone,
    cwd: context.cwd,
    sessionId: context.sessionId,
  })
  if (staleOutcome) return staleOutcome

  return (await emitSlowTaskWarning(context.allTasks, context.sessionId, context.cwd)) ?? {}
}

async function runRequireTasksChecks(parsed: ParsedInput): Promise<SwizHookOutput> {
  const { input, toolName, sessionId, transcriptPath, cwd } = parsed
  // Layer 1: Edit/Write file-path guard (see task-cli-governance.ts)
  const taskFileAccess = evaluateTaskFileAccess(input, toolName, sessionId)
  if (taskFileAccess) return taskFileAccess
  /** A broken queue must not prevent its explicit recovery command from running. */
  if (isTaskRecoveryCall(input, toolName)) return preToolUseAllow()
  // No opinion rather than allow: an explicit allow would auto-approve the read and bypass the
  // user's own permission rules. Exempt means this gate does not block, nothing more.
  if (isReadOnlyInspectionCall(input, toolName)) return {}

  let thresholds: GovernanceThresholds = GOVERNANCE_THRESHOLDS.strict
  try {
    const [settings, projectSettings] = await Promise.all([
      readSwizSettings({ strict: true }),
      readProjectSettings(cwd, { strict: true }),
    ])
    const effectiveSettings =
      (input._effectiveSettings as ReturnType<typeof getEffectiveSwizSettings> | undefined) ??
      getEffectiveSwizSettings(settings, sessionId, projectSettings)
    thresholds = resolveGovernanceThresholds(
      effectiveSettings.auditStrictness,
      effectiveSettings.autoContinue
    )
  } catch {
    // Settings read failure → use strict thresholds as default
  }

  const allTasks = overlayEventState(await readTasksForInput(input, sessionId), sessionId)
  const activeTasks = allTasks
    .filter((t) => isIncompleteTaskStatus(t.status))
    .map((t) => `#${t.id} (${t.status}): ${t.subject}`)

  const duplicateSubjectOutcome = checkDuplicateSubjectResolution(toolName, input, allTasks)
  if (duplicateSubjectOutcome) return duplicateSubjectOutcome

  return await runTaskStateChecks({
    input,
    toolName,
    sessionId,
    transcriptPath,
    cwd,
    allTasks,
    activeTasks,
    thresholds,
  })
}

function unexpectedHookFailureOutput(
  err: unknown,
  hookName: string,
  input?: Record<string, any>
): SwizHookOutput {
  const message = messageFromUnknownError(err)
  if (err instanceof TaskStateReadError) {
    const toolName = String(input?.tool_name ?? "")
    const mutatesTasks =
      isAnyProviderTaskCreateTool(toolName) || isAnyProviderTaskUpdateTool(toolName)
    const reason =
      `Task state unavailable (${hookName}): ${message}\n\n` +
      (mutatesTasks
        ? "This task mutation is blocked because the shared task state cannot be validated. "
        : "Continuing this tool call with task-state checks unavailable. ") +
      "Read, SendMessage and ordinary shell/file work remain available. " +
      "For diagnosis, run `cat hooks/pretooluse-task-governance.ts` from the Swiz checkout. " +
      "Coordinate shared-store recovery with its owner; do not delete or merge task directories to bypass this error."
    return mutatesTasks
      ? preToolUseDeny(reason)
      : preToolUseAllowWithContext(reason, reason, { rephrase: false })
  }
  return preToolUseDeny(
    `STOP. \u26a0\ufe0f ${hookName} encountered an unexpected error and is failing closed.\n\n` +
      `Error: ${message}\n\n` +
      formatActionPlan(
        [
          "Check that the hook file and its dependencies are intact.",
          "If the error persists, inspect the hook source at hooks/pretooluse-task-governance.ts.",
        ],
        { translateToolNames: true }
      )
  )
}

/**
 * Tools that must stay reachable at zero queue depth.
 *
 * Requiring an open task before Bash/Edit/Write is only recoverable because the tools that
 * *create* a task are not themselves gated. Today that holds by omission — those names simply do
 * not appear in this hook's matcher — and a future matcher widening would turn the gate into an
 * unrecoverable deadlock: no task means no tool call, and the only escape is blocked. The
 * exemption is stated here so it survives that change, and `require-tasks-escape-hatch.test.ts`
 * asserts it.
 */
export function isQueueRecoveryTool(toolName: string): boolean {
  return isAnyProviderTaskCreateTool(toolName) || isAnyProviderTaskUpdateTool(toolName)
}

export async function evaluatePretooluseRequireTasks(
  input: Record<string, any>
): Promise<SwizHookOutput> {
  if (!agentHasTaskToolsForHookPayload(input)) return {}
  // Never gate the way out of an empty queue.
  if (isQueueRecoveryTool(String(input.tool_name ?? ""))) return {}

  const toolName = String(input.tool_name ?? "")
  const taskFileAccess = evaluateTaskFileAccess(input, toolName)
  if (taskFileAccess) return taskFileAccess

  const parsed = await tryParseAndGuard(input)
  if (!parsed) return {}
  // Relax require-tasks pressure within the post-user-message grace window.
  if (await isWithinUserMessageGrace(input)) return {}
  return await runRequireTasksChecks(parsed)
}

export const requireTasksHook: SwizToolHook = {
  name: "pretooluse-require-tasks",
  event: "preToolUse",
  matcher: "Edit|Write|Bash",
  timeout: 35,

  async run(input) {
    try {
      return await evaluatePretooluseRequireTasks(input as Record<string, any>)
    } catch (err: unknown) {
      return unexpectedHookFailureOutput(err, "pretooluse-require-tasks", input)
    }
  },
}

export const requireTasksRunAsMainOptions: RunSwizHookAsMainOptions = {
  onStdinJsonError: (err) => unexpectedHookFailureOutput(err, "pretooluse-require-tasks"),
}

// ═══════════════════════════════════════════════════════════════════════════
// § 4. TaskUpdate Completion Governance (CLI enforcement + rate limiting)
// ═══════════════════════════════════════════════════════════════════════════

function shouldInspectShellInput(input: {
  tool_name?: string
  _env?: Record<string, string>
}): boolean {
  if (!isShellTool(input?.tool_name ?? "")) return false
  const payloadAgent = input?._env ? detectCurrentAgentFromEnv(input._env)?.id : undefined
  const envAgent = detectCurrentAgentFromEnv()?.id
  // Prefer the dispatching agent's env (payload._env) over the daemon's
  // process.env, which may be polluted with CODEX_* vars from launchctl.
  // Default to "claude" when neither source identifies an agent.
  const agent = payloadAgent ?? envAgent ?? "claude"
  return agent === "claude"
}

// ─── Sliding-window completion rate limiter ─────────────────────────────────

const WINDOW_MS = 5_000
export const MAX_COMPLETIONS_IN_WINDOW = 2

const completionTimestamps = new Map<string, number[]>()

function pruneWindow(timestamps: number[], now: number): number[] {
  const cutoff = now - WINDOW_MS
  return timestamps.filter((t) => t > cutoff)
}

interface TaskCounts {
  pending: number
  inProgress: number
}

function checkCompletionRateLimitForCount(
  sessionId: string,
  completionCount: number,
  taskCounts?: TaskCounts
): SwizHookOutput | null {
  if (completionCount <= 0) return null
  const now = Date.now()
  const existing = completionTimestamps.get(sessionId) ?? []
  const recent = pruneWindow(existing, now)

  if (recent.length + completionCount > MAX_COMPLETIONS_IN_WINDOW) {
    // Bypass rate limit when the planning buffer is healthy: the agent has
    // enough pending tasks queued that rapid completions are intentional
    // progress, not governance-bypassing shortcuts.
    if (taskCounts && taskCounts.pending >= 2 && taskCounts.inProgress >= 1) {
      for (let i = 0; i < completionCount; i++) recent.push(now)
      completionTimestamps.set(sessionId, recent)
      return null
    }

    completionTimestamps.set(sessionId, recent)
    const oldestInWindow = recent[0] ?? now
    const waitSec = Math.ceil((oldestInWindow + WINDOW_MS - now) / 1000)
    return denyTaskGovernance({
      kind: "completion-rate-limit",
      recentCompletionCount: recent.length,
      maxCompletions: MAX_COMPLETIONS_IN_WINDOW,
      waitSeconds: waitSec,
      sessionId,
    })
  }

  for (let i = 0; i < completionCount; i++) recent.push(now)
  completionTimestamps.set(sessionId, recent)
  return null
}

function checkCompletionRateLimit(
  sessionId: string,
  taskCounts?: TaskCounts
): SwizHookOutput | null {
  return checkCompletionRateLimitForCount(sessionId, 1, taskCounts)
}

async function checkNativeTaskDeletionGovernance(
  input: Record<string, any>,
  taskId: string,
  sessionId: string,
  cwd: string | undefined
): Promise<SwizHookOutput | null> {
  try {
    const [settings, projectSettings] = await Promise.all([
      readSwizSettings({ strict: true }),
      cwd ? readProjectSettings(cwd).catch(() => null) : Promise.resolve(null),
    ])
    // Overlay in-memory event state for TOCTOU safety on parallel deletions.
    const diskTasks = await readTasksForInput(input, sessionId)
    const allTasks = overlayEventState(diskTasks, sessionId)
    const effectiveSettings = getEffectiveSwizSettings(
      settings,
      sessionId,
      projectSettings ?? undefined
    )
    const thresholds = resolveGovernanceThresholds(
      effectiveSettings.auditStrictness,
      effectiveSettings.autoContinue
    )

    const incompleteTasks = allTasks.filter((t) => isIncompleteTaskStatus(t.status))
    const pendingTasks = incompleteTasks.filter((t) => t.status === "pending")
    const taskBeingDeleted = allTasks.find((t) => t.id === taskId)

    if (taskBeingDeleted && isIncompleteTaskStatus(taskBeingDeleted.status)) {
      const incompleteAfterDelete = incompleteTasks.length - 1
      const isPendingTask = taskBeingDeleted.status === "pending"
      const pendingAfterDelete = isPendingTask ? pendingTasks.length - 1 : pendingTasks.length

      // Allow early deletion if thresholds are still met after deletion.
      // This allows deleting incomplete tasks as long as governance minimums are maintained.
      const violatesThresholds =
        incompleteAfterDelete < thresholds.minIncomplete ||
        pendingAfterDelete < thresholds.minPending

      if (violatesThresholds) {
        return preToolUseDeny(
          buildTaskGovernanceMessage({
            kind: "native-deletion-threshold",
            taskId,
          })
        )
      }
    }
    // Optimistically record allowed deletion in event state + cache (TOCTOU fix).
    applyTaskUpdateEvent(sessionId, taskId, { status: "deleted" })
    if (taskBeingDeleted)
      applyCacheTaskUpdate(sessionId, { ...taskBeingDeleted, status: "deleted" })
  } catch {
    return null
  }
  return null
}

async function handleTaskDeletionCompletion(
  input: Record<string, any>,
  taskId: string,
  sessionId: string,
  cwd: string | undefined
): Promise<SwizHookOutput | null> {
  return await checkNativeTaskDeletionGovernance(input, taskId, sessionId, cwd)
}

async function resolveGovernanceThresholdsForSession(
  input: Record<string, any>,
  sessionId: string,
  cwd: string | undefined
): Promise<GovernanceThresholds> {
  try {
    const [settings, projectSettings] = await Promise.all([
      readSwizSettings({ strict: true }),
      cwd ? readProjectSettings(cwd).catch(() => null) : Promise.resolve(null),
    ])
    const effective =
      (input._effectiveSettings as ReturnType<typeof getEffectiveSwizSettings> | undefined) ??
      getEffectiveSwizSettings(settings, sessionId, projectSettings ?? undefined)
    return resolveGovernanceThresholds(effective.auditStrictness, effective.autoContinue)
  } catch {
    return GOVERNANCE_THRESHOLDS.strict
  }
}

/**
 * `taskAutoTransition` is global-scoped, so the dispatch-injected effective value and the global
 * file the service reads agree. An unreadable setting fails closed: the one-step completion stays
 * refused, which is non-destructive.
 */
async function resolveTaskAutoTransition(input: Record<string, any>): Promise<boolean> {
  const injected = input._effectiveSettings as
    | ReturnType<typeof getEffectiveSwizSettings>
    | undefined
  if (injected) return injected.taskAutoTransition
  try {
    return (await readSwizSettings({ strict: true })).taskAutoTransition
  } catch {
    return false
  }
}

async function enforceTaskCompletionThreshold(
  input: Record<string, any>,
  taskId: string,
  sessionId: string,
  cwd: string | undefined,
  allTasks: Awaited<ReturnType<typeof readTasksForInput>>
): Promise<SwizHookOutput | null> {
  const taskBeingCompleted = allTasks.find((task) => task.id === taskId)
  if (!taskBeingCompleted || !isIncompleteTaskStatus(taskBeingCompleted.status)) return null

  const thresholds = await resolveGovernanceThresholdsForSession(input, sessionId, cwd)
  const incompleteTasks = allTasks.filter((task) => isIncompleteTaskStatus(task.status))
  const pendingTasks = incompleteTasks.filter((task) => task.status === "pending")
  const incompleteAfter = incompleteTasks.length - 1
  const pendingAfter =
    taskBeingCompleted.status === "pending" ? pendingTasks.length - 1 : pendingTasks.length

  // Allow early completion if at least 2 pending tasks remain (sufficient planning buffer)
  // or if auto-continue is disabled (minPending === 0).
  const allowEarlyCompletion =
    pendingAfter >= 2 || (thresholds.minPending === 0 && incompleteAfter >= 0)
  const violatesThresholds =
    !allowEarlyCompletion &&
    (incompleteAfter < thresholds.minIncomplete || pendingAfter < thresholds.minPending)
  if (violatesThresholds) {
    return denyTaskGovernance({ kind: "completion-threshold", taskId }, input)
  }

  // Optimistically record in event state + cache for parallel TOCTOU safety. An evidenced
  // pending completion steps through in_progress, as the service hop does, so event state
  // sees two legal edges instead of reverting a direct pending → completed.
  if (taskBeingCompleted.status === "pending") {
    applyTaskUpdateEvent(sessionId, taskId, { status: "in_progress" })
  }
  applyTaskUpdateEvent(sessionId, taskId, { status: "completed" })
  applyCacheTaskUpdate(sessionId, { ...taskBeingCompleted, status: "completed" })
  return null
}

async function handleTaskCompletion(
  input: Record<string, any>,
  taskId: string,
  sessionId: string,
  cwd: string | undefined
): Promise<SwizHookOutput | null> {
  // Escape hatch — see skillOwnsWorkflow. Both the rate limit and the completion threshold are
  // state gates; the pending-completion shortcut above them stays enforced.
  if (await skillOwnsWorkflow(input, cwd)) return null

  // Read tasks first so counts are available for the rate-limit bypass check.
  const diskTasks = await readTasksForInput(input, sessionId)
  const allTasks = overlayEventState(diskTasks, sessionId)

  const incompleteBefore = allTasks.filter((t) => isIncompleteTaskStatus(t.status))
  const pendingBefore = incompleteBefore.filter((t) => t.status === "pending")
  const inProgressBefore = incompleteBefore.filter((t) => t.status === "in_progress")
  const rateLimited = checkCompletionRateLimit(sessionId, {
    pending: pendingBefore.length,
    inProgress: inProgressBefore.length,
  })
  if (rateLimited) return rateLimited

  // Check governance thresholds: completing this task must not drop
  // pending count below 2, even if it drops incomplete below the minimum.
  return await enforceTaskCompletionThreshold(input, taskId, sessionId, cwd, allTasks)
}

async function checkInProgressTransitionCap(
  taskId: string,
  sessionId: string,
  input: Record<string, any>
): Promise<SwizHookOutput | null> {
  const allTasks = await readTasksForInput(input, sessionId)
  const currentTask = allTasks.find((t) => t.id === taskId)
  if (!currentTask) return null
  const error = checkInProgressLimit(taskId, currentTask.status, "in_progress", allTasks)
  return error ? preToolUseDeny(error) : null
}

type NativeTaskUpdateResult = SwizHookOutput | "early_exit" | "continue"

async function handleNativeInProgressUpdate(
  taskId: string,
  sessionId: string,
  input: Record<string, any>
): Promise<NativeTaskUpdateResult> {
  // Escape hatch — see skillOwnsWorkflow. The cap is a state gate, so a skill that prescribes a
  // second concurrent in-progress task must not be blocked by it.
  if (!(await skillOwnsWorkflow(input, input.cwd as string | undefined))) {
    const transitionDenied = await checkInProgressTransitionCap(taskId, sessionId, input)
    if (transitionDenied) return transitionDenied
  }
  // Optimistically record in event state + cache for parallel TOCTOU safety.
  const allTasks = await readTasksForInput(input, sessionId)
  const currentTask = allTasks.find((t) => t.id === taskId)
  if (currentTask && currentTask.status !== "in_progress") {
    applyTaskUpdateEvent(sessionId, taskId, { status: "in_progress" })
    applyCacheTaskUpdate(sessionId, { ...currentTask, status: "in_progress" })
  }
  return "continue"
}

interface NativeTaskUpdateContext {
  input: Record<string, any>
  toolInput: Record<string, any>
  taskId: string
  sessionId: string
  cwd: string | undefined
}

async function handleNativeTaskUpdateStatus(
  context: NativeTaskUpdateContext
): Promise<NativeTaskUpdateResult> {
  if (context.toolInput.status === "deleted") {
    const deletionDenied = await handleTaskDeletionCompletion(
      context.input,
      context.taskId,
      context.sessionId,
      context.cwd
    )
    return deletionDenied ?? "continue"
  }
  if (context.toolInput.status === "in_progress") {
    return await handleNativeInProgressUpdate(context.taskId, context.sessionId, context.input)
  }
  if (context.toolInput.status !== "completed") return "early_exit"

  // A pending task closes in one update under the same contract as the service hop
  // (`completeTaskWithAutoTransition`): auto-transition on and evidence in the update. That
  // hop never widens the WIP front, so it is not held to the in_progress cap — otherwise
  // finished work at the cap could only be recorded as cancelled (#930).
  const allTasks = await readTasksForInput(context.input, context.sessionId)
  const currentTask = allTasks.find((task) => task.id === context.taskId)
  if (currentTask?.status === "pending") {
    const refusal = pendingCompletionRefusal(
      await resolveTaskAutoTransition(context.input),
      typeof context.toolInput.description === "string" ? context.toolInput.description : undefined
    )
    if (refusal) {
      return denyTaskGovernance(
        {
          kind: "pending-completion-shortcut",
          taskId: context.taskId,
          subject: currentTask.subject,
          reason: refusal,
        },
        context.input
      )
    }
  }

  const completionDenied = await handleTaskCompletion(
    context.input,
    context.taskId,
    context.sessionId,
    context.cwd
  )
  return completionDenied ?? "continue"
}

async function checkNativeTaskUpdateCompletion(
  input: Record<string, any>
): Promise<NativeTaskUpdateResult> {
  const toolInput = (input.tool_input ?? {}) as Record<string, any>
  const taskId = String(toolInput.taskId ?? "")
  if (!taskId) return "early_exit"

  const sessionId = resolveSafeSessionId(input.session_id as string | undefined)
  if (!sessionId) return "early_exit"

  const cwd = (input.cwd as string) ?? undefined
  const duplicateSubjectDenied = await checkTaskUpdateSubjectGovernance(input, sessionId)
  if (duplicateSubjectDenied) return duplicateSubjectDenied

  return await handleNativeTaskUpdateStatus({ input, toolInput, taskId, sessionId, cwd })
}

export async function runSwizTasksEnforcement(input: Record<string, any>): Promise<SwizHookOutput> {
  const command = String((input.tool_input as Record<string, any> | undefined)?.command ?? "")
  const sessionId = String(input.session_id ?? "")
  const cwd = (input.cwd as string) ?? undefined

  if (isBlockedSwizTaskFilesCommand(command)) {
    return preToolUseDenyTaskFileAccess(SWIZ_TASKS_FILES_DENY_MESSAGE, {
      blockedPath: command,
      sessionId,
    })
  }

  if (!isBlockedSwizTasksCliCommand(command)) {
    return preToolUseAllow("")
  }

  if (
    sessionId &&
    (await scheduleAutoSteer(sessionId, SWIZ_TASKS_CLI_DENY_MESSAGE, undefined, cwd))
  ) {
    return preToolUseAllow(SWIZ_TASKS_CLI_DENY_MESSAGE)
  }
  return preToolUseDeny(SWIZ_TASKS_CLI_DENY_MESSAGE)
}

function isNativeTaskTool(toolName: string): boolean {
  return toolName === "TaskUpdate"
}

export async function evaluatePretooluseEnforceTaskupdate(input: unknown): Promise<SwizHookOutput> {
  const parsed = toolHookInputSchema.parse(input)
  const rec = parsed as unknown as Record<string, any>
  const toolName = String(rec.tool_name ?? "")
  if (!hasTaskGovernanceSurface(rec, toolName)) return {}

  // Within the post-user-message grace window, skip completion governance (rate
  // limits, thresholds, shortcut blocks) but keep the swiz-tasks-files integrity
  // enforcement below — tampering with task state is never relaxed.
  const withinGrace = await isWithinUserMessageGrace(rec)

  if (isNativeTaskTool(toolName) && !withinGrace) {
    const n = await checkNativeTaskUpdateCompletion(rec)
    if (n === "early_exit") return {}
    if (n !== "continue") return n
  }

  if (!shouldInspectShellInput(parsed)) return {}

  return await runSwizTasksEnforcement(rec)
}

export const enforceTaskupdateHook: SwizToolHook = {
  name: "pretooluse-enforce-taskupdate",
  event: "preToolUse",
  timeout: 35,

  run(input) {
    return evaluatePretooluseEnforceTaskupdate(input)
  },
}

// ═══════════════════════════════════════════════════════════════════════════
// § 5. Merged Task Governance — single entry point for all preToolUse
// ═══════════════════════════════════════════════════════════════════════════

type ParsedGovernanceInput = ReturnType<typeof toolHookInputSchema.parse>

function validateNativeTaskUpdateInput(toolInput: Record<string, any>): SwizHookOutput | null {
  if (typeof toolInput.subject === "string" && isTaskSubjectWorkDeferral(toolInput.subject)) {
    return preToolUseDeny(
      `Deferral tactic detected: task subject "${toolInput.subject}" uses deferral framing. ` +
        "All work is to be completed in this session. There is no follow-up session. " +
        "Replace it with concrete current-session work, start it now, or record a real blocker with evidence."
    )
  }

  const unsupported = Object.keys(toolInput).filter((key) => !TASK_UPDATE_ALLOWED_FIELDS.has(key))
  if (unsupported.length === 0) return null
  const allowed = [...TASK_UPDATE_ALLOWED_FIELDS].join(", ")
  return preToolUseDeny(
    `${taskUpdateToolName()} received unsupported field(s): ${unsupported.map((field) => `\`${field}\``).join(", ")}.

` + `Allowed fields: ${allowed}.`
  )
}

async function completeNativeTaskUpdatePath(
  input: Record<string, any>,
  parsed: ParsedGovernanceInput
): Promise<SwizHookOutput> {
  const outcome = await checkNativeTaskUpdateCompletion(input)
  if (outcome === "early_exit") return {}
  if (outcome !== "continue") return outcome
  return shouldInspectShellInput(parsed) ? await runSwizTasksEnforcement(input) : {}
}

/**
 * Pre-screen: reject any blocked-tool attempt to edit swiz task files or
 * run a swiz CLI command that mutates task files. Applies even outside a
 * recognized project root so task-state tampering is always blocked.
 */
export function evaluateBlockedTaskFilesPrecheck(
  input: Record<string, any>,
  toolName: string,
  toolInput: Record<string, any>
): SwizHookOutput | null {
  return evaluateTaskFileAccess({ ...input, tool_input: toolInput }, toolName)
}

/**
 * Global pending-task overflow guard. Returns the deny outcome when pending
 * tasks exceed the overflow limit and a TaskList sync is required; null when
 * no block fires or the check is not applicable (TaskList itself, agent
 * without task tools, missing session, non-enforcement project).
 */
export async function evaluatePendingOverflowGuard(
  input: Record<string, any>,
  toolName: string
): Promise<SwizHookOutput | null> {
  if (isTaskListTool(toolName)) return null
  if (!hasTaskGovernanceSurface(input, toolName)) return null

  const sessionId = resolveSafeSessionId(input.session_id as string | undefined)
  const cwd: string = (input.cwd as string) ?? process.cwd()
  if (!sessionId) return null
  if (!(await isTaskEnforcementProject(input, cwd))) return null
  // Escape hatch — see skillOwnsWorkflow.
  if (await skillOwnsWorkflow(input, cwd)) return null

  const allTasks = overlayEventState(await readTasksForInput(input, sessionId), sessionId)
  return checkPendingOverflowGate(input, toolName, sessionId, allTasks) ?? null
}

/**
 * Native TaskUpdate branch. Validates allowed schema fields,
 * runs completion / deletion / rate-limit governance, and runs CLI input
 * enforcement when the call is a shell-based task command.
 */
export async function evaluateNativeTaskUpdatePath(
  input: Record<string, any>,
  toolInput: Record<string, any>,
  parsed: ParsedGovernanceInput
): Promise<SwizHookOutput> {
  const invalidInput = validateNativeTaskUpdateInput(toolInput)
  if (invalidInput) return invalidInput

  return await completeNativeTaskUpdatePath(input, parsed)
}

/**
 * TaskCreate / TodoWrite branch. Enforces subject governance (duplicate
 * detection) and rejects compound or task-shaped subjects via the central
 * subject detector unless the pending task buffer is already healthy.
 */
export async function evaluateTaskCreatePath(
  input: Record<string, any>,
  toolInput: Record<string, any>
): Promise<SwizHookOutput> {
  const subject: string = (toolInput?.subject as string) ?? ""
  if (isTaskSubjectWorkDeferral(subject)) {
    return preToolUseDeny(
      `Deferral tactic detected: task subject "${subject}" uses deferral framing. ` +
        "All work is to be completed in this session. There is no follow-up session. " +
        "Replace it with concrete current-session work, start it now, or record a real blocker with evidence."
    )
  }
  const staleOutcome = await checkOpenTaskUpdateRecency(input)
  if (staleOutcome) return staleOutcome

  const duplicateOutcome = await checkTaskCreateSubjectGovernance(input, subject)
  if (duplicateOutcome) return duplicateOutcome

  const result = detect(subject)
  if (result.matched) {
    if (await sessionHasHealthyPendingTaskBuffer(input)) return allowCompoundSubjectWithBuffer()
    return preToolUseDeny(formatMessage(result))
  }
  return preToolUseAllow()
}

async function evaluateBlockedToolCliInput(
  input: Record<string, any>,
  parsed: ParsedGovernanceInput
): Promise<SwizHookOutput | null> {
  if (!shouldInspectShellInput(parsed)) return null

  const cliResult = await runSwizTasksEnforcement(input)
  if (!cliResult || Object.keys(cliResult).length === 0) return null
  const hookOutput = (cliResult as Record<string, any>).hookSpecificOutput as
    | Record<string, any>
    | undefined
  return hookOutput?.permissionDecision === "deny" ? cliResult : null
}

/**
 * Edit / Write / Bash branch. Applies project-scope guard conditions,
 * blocked-task-file deny, CLI enforcement when applicable, and the full
 * require-tasks check pipeline. Empty-output early-exit when guards fail.
 */
export async function evaluateBlockedToolPath(
  input: Record<string, any>,
  parsed: ParsedGovernanceInput,
  toolName: string
): Promise<SwizHookOutput> {
  const sessionId = resolveSafeSessionId(input.session_id as string | undefined)
  const cwd: string = (input.cwd as string) ?? process.cwd()

  if (!validateGuardConditions(sessionId, toolName, input)) return {}
  if (!(await isTaskEnforcementProject(input, cwd))) return {}

  const transcriptPath: string = (input.transcript_path as string) ?? ""

  const taskFileAccess = evaluateTaskFileAccess(input, toolName, sessionId ?? undefined)
  if (taskFileAccess) return taskFileAccess

  const cliDenied = await evaluateBlockedToolCliInput(input, parsed)
  if (cliDenied) return cliDenied

  return await runRequireTasksChecks({
    input,
    toolName,
    sessionId: sessionId as string,
    transcriptPath,
    cwd,
  })
}

/**
 * Catch-all branch for non-blocked tools. Runs the `swiz tasks` CLI
 * enforcement pass for shell calls that may invoke the CLI directly;
 * returns an empty output otherwise.
 */
export async function evaluateOtherShellToolPath(
  input: Record<string, any>,
  parsed: ParsedGovernanceInput
): Promise<SwizHookOutput> {
  if (shouldInspectShellInput(parsed)) {
    return await runSwizTasksEnforcement(input)
  }
  return {}
}

async function dispatchTaskGovernancePath(
  input: Record<string, any>,
  parsed: ParsedGovernanceInput,
  toolName: string,
  toolInput: Record<string, any>
): Promise<SwizHookOutput> {
  if (isNativeTaskTool(toolName)) {
    return await evaluateNativeTaskUpdatePath(input, toolInput, parsed)
  }
  if (isTaskCreateTool(toolName)) return await evaluateTaskCreatePath(input, toolInput)
  if (isBlockedTool(toolName)) return await evaluateBlockedToolPath(input, parsed, toolName)
  return await evaluateOtherShellToolPath(input, parsed)
}

export async function evaluatePretooluseTaskGovernance(rawInput: unknown): Promise<SwizHookOutput> {
  const parsed = toolHookInputSchema.parse(rawInput)
  const input = parsed as unknown as Record<string, any>
  const toolName = String(input.tool_name ?? "")
  const toolInput: Record<string, any> = (input.tool_input as Record<string, any>) ?? {}

  const blockedTaskFiles = evaluateBlockedTaskFilesPrecheck(input, toolName, toolInput)
  if (blockedTaskFiles) return blockedTaskFiles
  /** Preserve file integrity before bypassing task-state gates, including pending overflow. */
  if (isTaskRecoveryCall(input, toolName)) return preToolUseAllow()

  // Codex has no native task planning tools; its tools do not depend on task state.
  // Keep the task-file integrity precheck above while bypassing workflow gates.
  if (isCodexTaskGovernanceExempt(input)) return {}

  if (!hasTaskGovernanceSurface(input, toolName)) return {}

  // Fully relax workflow-governance blocks for a short window after a user message.
  // The task-file integrity precheck above still applies; only the buffer/staleness/
  // rate-limit/minimums pressure is suspended so a fresh request can be acted on at once.
  if (await isWithinUserMessageGrace(input)) return {}

  const overflow = await evaluatePendingOverflowGuard(input, toolName)
  if (overflow) return overflow

  return await dispatchTaskGovernancePath(input, parsed, toolName, toolInput)
}

function isDenyOutput(out: SwizHookOutput | null | undefined): boolean {
  if (!out || typeof out !== "object") return false
  const hso = (out as Record<string, any>).hookSpecificOutput as Record<string, any> | undefined
  return hso?.permissionDecision === "deny"
}

function buildDeferralTaskContext(
  allTasks: Array<{ status: string; subject: string }>
): string | null {
  const deferralTaskCount = allTasks.filter(
    (task) => isIncompleteTaskStatus(task.status) && isTaskSubjectWorkDeferral(task.subject)
  ).length
  if (deferralTaskCount === 0) return null

  const subjectText = deferralTaskCount === 1 ? "task subject" : "task subjects"
  const verb = deferralTaskCount === 1 ? "uses" : "use"
  return (
    `Deferral tactic detected: ${deferralTaskCount} active ${subjectText} ${verb} deferral framing. ` +
    "All work is to be completed in this session. There is no follow-up session. " +
    "Replace it with concrete current-session work, start it now, or record a real blocker with evidence."
  )
}

function withDeferralTaskContext(baseContext: string, deferralContext: string | null): string {
  return deferralContext ? `${baseContext}\n\n${deferralContext}` : baseContext
}

async function readTaskCountsForTrace(
  sessionId: string | null,
  input: Record<string, any>
): Promise<{
  allTasks: Array<{ id: string; status: string; subject: string }>
  pending: number
  inProgress: number
  total: number
}> {
  if (!sessionId) return { allTasks: [], pending: 0, inProgress: 0, total: 0 }
  const allTasks = overlayEventState(await readTasksForInput(input, sessionId), sessionId)
  let pending = 0
  let inProgress = 0
  for (const t of allTasks) {
    if (t.status === "pending") pending++
    else if (t.status === "in_progress") inProgress++
  }
  return { allTasks, pending, inProgress, total: allTasks.length }
}

type TaskTraceCounts = Awaited<ReturnType<typeof readTaskCountsForTrace>>

async function buildLowPendingTrace(
  input: Record<string, any>,
  stateLead: string,
  pending: number,
  deferralContext: string | null
): Promise<string> {
  const hints = await fetchIssueHints(input.cwd as string | undefined)
  const hintSuffix =
    !deferralContext && hints.length > 0 ? ` Open issues to consider: ${hints.join("; ")}.` : ""
  const bufferMessage =
    pending === 0
      ? `${stateLead} What should we do next? Add a pending task to keep the planning buffer stable.`
      : `${stateLead} What should we do next? Add one more pending task to keep the buffer stable.`
  return withDeferralTaskContext(
    replaceTaskGovernanceSynonyms(`${bufferMessage}${hintSuffix}`),
    deferralContext
  )
}

async function formatTaskTraceContext(
  input: Record<string, any>,
  counts: TaskTraceCounts
): Promise<string> {
  // No native task tools: the queue can never fill, so nagging about it is pure noise.
  if (await nativeTaskToolsProvenAbsent(input)) return ""

  // A skill is driving: the state gates have stood down, so the advisory that prescribes the same
  // remedy is noise attached to every tool result for the skill's duration.
  if (await hasActiveSkillForHookPayload(input)) return ""

  const stateLead = formatTaskStateLead({
    total: counts.total,
    incomplete: counts.pending + counts.inProgress,
    pending: counts.pending,
    inProgress: counts.inProgress,
  })
  const deferralContext = buildDeferralTaskContext(counts.allTasks)

  if (counts.total === 0 || (counts.pending === 0 && counts.inProgress === 0)) {
    return withDeferralTaskContext(
      replaceTaskGovernanceSynonyms(
        `${stateLead} What are we working on? Create tasks before starting implementation.`
      ),
      deferralContext
    )
  }
  if (counts.inProgress === 0) {
    return withDeferralTaskContext(
      replaceTaskGovernanceSynonyms(
        `${stateLead} What are we currently working on? Claim a pending task with TaskUpdate before starting.`
      ),
      deferralContext
    )
  }
  if (counts.pending <= 1) {
    return await buildLowPendingTrace(input, stateLead, counts.pending, deferralContext)
  }
  return withDeferralTaskContext(
    replaceTaskGovernanceSynonyms(`${stateLead} On track — good task hygiene.`),
    deferralContext
  )
}

async function buildTraceContext(rawInput: unknown): Promise<string> {
  try {
    const input = rawInput as Record<string, any>
    const sessionId = resolveSafeSessionId(input?.session_id as string | undefined)
    return await formatTaskTraceContext(input, await readTaskCountsForTrace(sessionId, input))
  } catch (err) {
    if (err instanceof TaskStateReadError) throw err
    return `Task state unavailable: ${(err as Error)?.message ?? err}`
  }
}

export const COMPLIANCE_SUPPRESS_THRESHOLD_MS = 30_000

/** Pure check: returns true when the given entry represents 30+ seconds of healthy compliance. */
export function isComplianceSuppressible(
  entry: { state: string; at: number } | null,
  now = Date.now()
): boolean {
  if (!entry || entry.state !== "healthy") return false
  return now - entry.at >= COMPLIANCE_SUPPRESS_THRESHOLD_MS
}

export async function shouldSuppressGovernanceTrace(input: Record<string, any>): Promise<boolean> {
  const sessionId = resolveSafeSessionId(input?.session_id as string | undefined)
  if (!sessionId) return false
  try {
    const entry = await getCurrentComplianceEntry(sessionId)
    if (entry && entry.state === "healthy") {
      const toolName = (input?.tool_name as string) ?? ""
      if (isCodeChangeTool(toolName) || isAnyProviderTaskUpdateTool(toolName)) {
        return true
      }
    }
    return isComplianceSuppressible(entry)
  } catch {
    return false
  }
}

const pretooluseTaskGovernance: SwizToolHook = {
  name: "pretooluse-task-governance",
  event: "preToolUse",
  timeout: 35,

  async run(input) {
    try {
      const result = await evaluatePretooluseTaskGovernance(input)
      if (isDenyOutput(result)) return result
      if (isCodexTaskGovernanceExempt(input as Record<string, any>)) return {}
      if (await shouldSuppressGovernanceTrace(input as Record<string, any>)) return {}
      const trace = await buildTraceContext(input)
      // Advice only: an allow here would skip the user's permission prompt (#963).
      return { systemMessage: trace, hookSpecificOutput: hsoPreToolUseAdvisory({ context: trace }) }
    } catch (err: unknown) {
      return unexpectedHookFailureOutput(err, "pretooluse-task-governance", input)
    }
  },
}

export default pretooluseTaskGovernance
