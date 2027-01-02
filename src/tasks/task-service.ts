import { readFile, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { resolveTranslationAgent } from "../agent-paths.ts"
import { type AgentDef, translateMatcher } from "../agents.ts"
import { RESET } from "../ansi.ts"
import { finishTaskDeadline } from "../deadlines/task-deadlines.ts"
import { getGitClient } from "../git/client.ts"
import {
  PROJECT_STATES,
  type ProjectState,
  readProjectState,
  readSwizSettings,
  STATE_TRANSITIONS,
  writeProjectState,
} from "../settings.ts"
import { computeSubjectFingerprint } from "../subject-fingerprint.ts"
import { createDefaultTaskStore } from "../task-roots.ts"
import { getLockPathForFile, withFileLock } from "../utils/file-lock.ts"
import { splitJsonlLines, tryParseJsonLine } from "../utils/jsonl.ts"
import { DuplicateTaskError, findCollidingTask } from "./task-collisions.ts"
import { pendingCompletionRefusal } from "./task-evidence.ts"
import {
  compareTaskIds,
  isIncompleteTaskStatus,
  legacySessionPrefix,
  parseTaskId,
  readTaskStore,
  readTasks,
  resolveLegacyTaskStoreKey,
  STATUS_STYLE,
  sessionPrefix,
  type Task,
  type TaskStoreKey,
  taskStoreDirName,
  writeAudit,
  writeTask,
} from "./task-repository.ts"
import { collectIncompleteTasks, getTaskStoreKeys, resolveTaskById } from "./task-resolver.ts"
import { readTaskStorePath } from "./task-store-layout.ts"
import { taskStoreId } from "./task-store-path.ts"
import { detect, formatMessage } from "./task-subject-validation.ts"
import { verifyTaskSubject } from "./task-subject-verification.ts"
import { parseIsoTimestampMs } from "./task-timing.ts"

export { compareTaskIds, legacySessionPrefix, parseTaskId, sessionPrefix }

/** A task id's sequence within this store, or 0 when it belongs to another prefix or is malformed. */
function sequenceFor(taskId: string, prefix: string): number {
  const parsed = parseTaskId(taskId)
  const seq = parsed.prefix === prefix || parsed.prefix === null ? parsed.seq : 0
  return Number.isNaN(seq) ? 0 : seq
}

const AUDIT_TASK_ID_RE = /"taskId":"([^"]+)"/

/** Highest sequence the store's audit log has ever named; 0 when it has no log. */
async function highestAuditedSequence(storeKey: TaskStoreKey, prefix: string): Promise<number> {
  let text: string
  try {
    const dir = await readTaskStorePath(storeKey, createDefaultTaskStore().tasksDir)
    text = await readFile(join(dir, ".audit-log.jsonl"), "utf-8")
  } catch {
    return 0
  }
  let highest = 0
  for (const line of splitJsonlLines(text)) {
    const taskId = AUDIT_TASK_ID_RE.exec(line)?.[1]
    if (taskId) highest = Math.max(highest, sequenceFor(taskId, prefix))
  }
  return highest
}

// ─── Actions ─────────────────────────────────────────────────────────────────

/**
 * Window in which an identical TaskCreate (same subject, description, activeForm and
 * deadlineId) is treated as an idempotent retry / concurrent duplicate and returns the
 * existing incomplete task instead of throwing DuplicateTaskError (#993).
 *
 * Covers concurrent tool batches as well as the MCP daemon timeout (5s) + restart retry
 * (3s) + second timeout (5s) + in-process fallback path.
 */
export const IDEMPOTENT_CREATE_WINDOW_MS = 30_000
const IDEMPOTENT_CREATE_CLOCK_SKEW_MS = 1_000

const inProcessCreateQueues = new Map<string, Promise<unknown>>()

/**
 * Serialize task creation per store both within this process (zero-poll promise queue)
 * and across processes (file lock), preventing duplicate ID allocation and races between
 * concurrent creates or daemon-to-fallback retries (#993).
 */
async function withTaskCreateLock<T>(storeKey: TaskStoreKey, fn: () => Promise<T>): Promise<T> {
  const root = resolve(createDefaultTaskStore().tasksDir)
  const lockPath = getLockPathForFile(`${root}\0${taskStoreDirName(storeKey)}\0create`)
  const previous = inProcessCreateQueues.get(lockPath) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolveQueue) => {
    release = resolveQueue
  })
  const tail = previous.then(() => current)
  inProcessCreateQueues.set(lockPath, tail)
  await previous
  try {
    return await withFileLock(lockPath, fn)
  } finally {
    release()
    if (inProcessCreateQueues.get(lockPath) === tail) {
      inProcessCreateQueues.delete(lockPath)
    }
  }
}

export interface CreateTaskOptions {
  sessionId: string
  /** Explicit address for callers that already know the store kind. */
  storeKey?: TaskStoreKey
  subject: string
  description: string
  /** Present continuous form for spinner display (e.g., 'Fixing login bug') */
  activeForm?: string
  deadlineId?: string
  /** Working directory to associate with the task. Defaults to `process.cwd()`. */
  cwd?: string
  /** Skip compound-subject validation. Used by internal callers (e.g. mergeActionPlanIntoTasks). */
  skipSubjectValidation?: boolean
  /** Clock override for deterministic window tests; defaults to `Date.now()`. */
  nowMs?: number
}

/**
 * Core in-process task creation — no console output, no side-effects beyond disk writes.
 * Use this from hooks and services that need to create tasks without subprocess overhead.
 */
export async function createTaskInProcess(opts: CreateTaskOptions): Promise<Task> {
  return (await createTaskWithOutcome(opts)).task
}

/** Expose actual insertion separately from recovery of an idempotent request. */
export async function createTaskWithOutcome(
  opts: CreateTaskOptions
): Promise<{ task: Task; created: boolean }> {
  const { sessionId, subject, description, cwd = process.cwd() } = opts
  const storeKey = opts.storeKey ?? (await resolveLegacyTaskStoreKey(sessionId, cwd))

  validateTaskSubject(subject, opts.skipSubjectValidation)

  return withTaskCreateLock(storeKey, async () => {
    const nowMs = opts.nowMs ?? Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const tasks = await readTaskStore(storeKey)
    // A retry after the task write but before its deadline binding must recover the same task.
    const retry = retriedDeadlineTask(tasks, opts.deadlineId)
    if (retry) return { task: retry, created: false }

    // Concurrent identical creates or transport retries within a short window are idempotent (#993).
    const recentIdentical = findRecentIdenticalTask(tasks, opts, nowMs)
    if (recentIdentical) return { task: recentIdentical, created: false }

    validateTaskCollision(subject, tasks)

    const prefix = sessionPrefix(taskStoreId(storeKey))
    const maxFileSeq = tasks.reduce((m, t) => Math.max(m, sequenceFor(t.id, prefix)), 0)
    // Pruning deletes task files, so the highest file alone moves backwards and reissues ids that
    // audit entries, blocker edges and commit messages still name (#972). The audit log is
    // append-only and every create writes to it, so it is the high-water mark.
    const maxSeq = Math.max(maxFileSeq, await highestAuditedSequence(storeKey, prefix))
    const id = `${prefix}-${maxSeq + 1}`

    const task: Task = {
      id,
      subject,
      description,
      activeForm: opts.activeForm,
      ...(opts.deadlineId ? { deadlineId: opts.deadlineId } : {}),
      status: "pending",
      startedAt: null,
      completedAt: null,
      createdAt: nowIso,
      statusChangedAt: nowIso,
      elapsedMs: 0,
      subjectFingerprint: computeSubjectFingerprint(subject),
      blocks: [],
      blockedBy: [],
    }

    await writeTask(storeKey, task, cwd)
    await writeAudit(storeKey, {
      timestamp: nowIso,
      taskId: id,
      action: "create",
      newStatus: "pending",
      subject,
      ...(opts.deadlineId ? { deadlineId: opts.deadlineId } : {}),
    })

    return { task, created: true }
  })
}

function retriedDeadlineTask(tasks: Task[], deadlineId?: string): Task | undefined {
  return deadlineId ? tasks.find((task) => task.deadlineId === deadlineId) : undefined
}

function taskCreatedAtMs(task: Task): number | null {
  const explicit = parseIsoTimestampMs(task.createdAt)
  if (explicit !== null) return explicit
  // Legacy records without `createdAt` only reflect creation time while still pending.
  return task.status === "pending" ? parseIsoTimestampMs(task.statusChangedAt) : null
}

function matchesCreateRequest(
  task: Task,
  opts: Pick<CreateTaskOptions, "subject" | "description" | "activeForm" | "deadlineId">
): boolean {
  return (
    isIncompleteTaskStatus(task.status) &&
    task.subject === opts.subject &&
    task.description === opts.description &&
    (task.activeForm ?? undefined) === (opts.activeForm ?? undefined) &&
    (task.deadlineId ?? undefined) === (opts.deadlineId ?? undefined)
  )
}

function recentCreatedAtMs(task: Task, nowMs: number): number | null {
  const createdAtMs = taskCreatedAtMs(task)
  if (createdAtMs === null) return null
  const ageMs = nowMs - createdAtMs
  if (ageMs < -IDEMPOTENT_CREATE_CLOCK_SKEW_MS || ageMs > IDEMPOTENT_CREATE_WINDOW_MS) {
    return null
  }
  return createdAtMs
}

function findRecentIdenticalTask(
  tasks: readonly Task[],
  opts: Pick<CreateTaskOptions, "subject" | "description" | "activeForm" | "deadlineId">,
  nowMs: number
): Task | undefined {
  let best: Task | undefined
  let bestCreatedAt = -Infinity
  for (const task of tasks) {
    if (!matchesCreateRequest(task, opts)) continue
    const createdAtMs = recentCreatedAtMs(task, nowMs)
    if (createdAtMs !== null && createdAtMs >= bestCreatedAt) {
      best = task
      bestCreatedAt = createdAtMs
    }
  }
  return best
}

export function validateTaskCollision(
  subject: string,
  tasks: readonly Task[],
  excludeTaskId?: string
): void {
  const collision = findCollidingTask(
    subject,
    tasks.filter((task) => isIncompleteTaskStatus(task.status)),
    excludeTaskId
  )
  if (collision) throw new DuplicateTaskError(subject, collision)
}

export function validateTaskSubject(subject: string, skipCompoundValidation = false): void {
  if (!subject.trim()) throw new Error("Task subject must not be empty")
  if (skipCompoundValidation) return
  const detection = detect(subject)
  if (detection.matched) throw new Error(formatMessage(detection))
}

// ─── Merge skill steps into tasks ───────────────────────────────────────────

export interface MergeStep {
  subject: string
  description?: string
}

/** Options for {@link mergeIntoTasks} (tool-name translation matches action plans). */
export interface MergeIntoTasksOptions {
  /**
   * When true (default), rewrite canonical tool tokens in subject/description
   * using the detected agent's tool alias table (`AgentDef.toolAliases`).
   */
  translateToolNames?: boolean
  agent?: AgentDef | null
  observedToolNames?: Iterable<string>
}

function translateMergedTaskText(text: string, agent: AgentDef | null): string {
  if (agent === null) return text
  return translateMatcher(text, agent) ?? text
}

function resolveStepText(
  text: string | undefined,
  translate: boolean,
  agent: AgentDef | null
): string | undefined {
  if (text === undefined) return undefined
  return translate ? translateMergedTaskText(text, agent) : text
}

interface MergeTaskContext {
  sessionId: string
  cwd: string
  translate: boolean
  agent: AgentDef | null
}

async function tryCreateMergedStepTask(
  ctx: MergeTaskContext,
  step: MergeStep,
  incomplete: Task[]
): Promise<Task | null> {
  const subject = resolveStepText(step.subject, ctx.translate, ctx.agent) ?? step.subject
  if (findCollidingTask(subject, incomplete)) return null

  try {
    const description = resolveStepText(step.description, ctx.translate, ctx.agent)
    const { task, created } = await createTaskWithOutcome({
      sessionId: ctx.sessionId,
      subject,
      description: description ?? subject,
      cwd: ctx.cwd,
      skipSubjectValidation: true,
    })
    if (!created) return null
    incomplete.push(task)
    return task
  } catch (err) {
    if (err instanceof DuplicateTaskError) return null
    throw err
  }
}

/**
 * Merge a list of steps into the session's task list, skipping any step whose
 * subject overlaps with an existing pending or in_progress task.
 * Returns the tasks that were actually created.
 */
export async function mergeIntoTasks(
  sessionId: string,
  steps: MergeStep[],
  cwd = process.cwd(),
  options?: MergeIntoTasksOptions
): Promise<Task[]> {
  const translate = options?.translateToolNames !== false
  const agent = translate
    ? resolveTranslationAgent({
        agent: options?.agent,
        observedToolNames: options?.observedToolNames,
      })
    : null

  const existing = await readTasks(sessionId)
  const incomplete = existing.filter((t) => isIncompleteTaskStatus(t.status))
  const ctx: MergeTaskContext = { sessionId, cwd, translate, agent }

  const created: Task[] = []
  for (const step of steps) {
    const task = await tryCreateMergedStepTask(ctx, step, incomplete)
    if (task) created.push(task)
  }
  return created
}

/** CLI-facing task creation — wraps `createTaskInProcess` with console output. */
export async function createTask(
  sessionId: string,
  subject: string,
  description: string,
  cwd?: string
): Promise<void> {
  const task = await createTaskInProcess({ sessionId, subject, description, cwd })
  const { emoji, color } = STATUS_STYLE.pending
  console.log(`\n  ${emoji} Created #${task.id}: ${color}pending${RESET}`)
  console.log(`     ${subject}\n`)
}

export interface EnsureFileBackedTaskOptions {
  sessionId: string
  taskId: string
  filterCwd?: string
  subject?: string
  description?: string
  activeForm?: string
  status?: Task["status"]
  allowPlaceholderSubject?: boolean
}

function buildStubTask(
  taskId: string,
  subject: string,
  opts: Pick<EnsureFileBackedTaskOptions, "description" | "activeForm" | "status">
): Task {
  const status = opts.status ?? "in_progress"
  return {
    id: taskId,
    subject,
    description: opts.description ?? subject,
    activeForm: opts.activeForm,
    status,
    startedAt: status === "in_progress" ? Date.now() : null,
    completedAt: status === "completed" ? Date.now() : null,
    ...(status === "completed" ? { completionTimestamp: new Date().toISOString() } : {}),
    statusChangedAt: new Date().toISOString(),
    elapsedMs: 0,
    blocks: [],
    blockedBy: [],
  }
}

async function isTaskMissing(
  sessionId: string,
  taskId: string,
  filterCwd?: string
): Promise<boolean> {
  try {
    await resolveTaskById(taskId, sessionId, filterCwd)
    return false
  } catch (error) {
    if (error instanceof Error && error.message.includes("not found")) return true
    throw error
  }
}

/** Max sessions to scan when recovering task subjects from audit logs. */
const AUDIT_RECOVERY_MAX_SESSIONS = 10

/**
 * Scan recent audit logs to recover a task's original subject.
 * Searches the most recently modified session audit logs for a non-placeholder
 * `create` entry matching the given taskId. This recovers metadata lost when
 * tasks created by the native TaskCreate tool survive compaction but their
 * file-store entries are in a session directory that's no longer resolvable.
 */
function isValidRecoveredSubject(entry: unknown, taskId: string): entry is Record<string, any> {
  if (typeof entry !== "object" || !entry) return false
  const e = entry as Record<string, any>
  const subject = e.subject
  return (
    e.taskId === taskId &&
    e.action === "create" &&
    typeof subject === "string" &&
    subject.length > 0 &&
    !subject.startsWith("Task #") &&
    !subject.startsWith("Recovered task #")
  )
}

async function collectSessionMtimes(
  tasksDir: string
): Promise<{ storeKey: TaskStoreKey; mtime: number }[]> {
  let storeKeys: TaskStoreKey[]
  try {
    storeKeys = await getTaskStoreKeys(undefined, tasksDir)
  } catch {
    return []
  }

  const withMtime: { storeKey: TaskStoreKey; mtime: number }[] = []
  for (const storeKey of storeKeys) {
    try {
      const { mtimeMs } = await stat(
        join(await readTaskStorePath(storeKey, tasksDir), ".audit-log.jsonl")
      )
      withMtime.push({ storeKey, mtime: mtimeMs })
    } catch {}
  }
  withMtime.sort((a, b) => b.mtime - a.mtime)
  return withMtime
}

function tryParseAuditEntry(line: string, taskId: string): string | null {
  const entry = tryParseJsonLine(line)
  if (entry === undefined || typeof entry !== "object" || Array.isArray(entry)) return null
  const e = entry as Record<string, any>
  if (!isValidRecoveredSubject(e, taskId)) return null
  return typeof e.subject === "string" ? e.subject : null
}

async function searchAuditLogForTask(auditPath: string, taskId: string): Promise<string | null> {
  try {
    const content = await readFile(auditPath, "utf-8")
    for (const line of splitJsonlLines(content)) {
      const subject = tryParseAuditEntry(line, taskId)
      if (subject) return subject
    }
  } catch {}
  return null
}

async function recoverSubjectFromAuditLogs(
  taskId: string,
  tasksDir: string
): Promise<string | null> {
  const withMtime = await collectSessionMtimes(tasksDir)
  for (const { storeKey } of withMtime.slice(0, AUDIT_RECOVERY_MAX_SESSIONS)) {
    const auditPath = join(await readTaskStorePath(storeKey, tasksDir), ".audit-log.jsonl")
    const subject = await searchAuditLogForTask(auditPath, taskId)
    if (subject) return subject
  }
  return null
}

async function resolveTaskSubject(
  taskId: string,
  subject: string | undefined,
  allowPlaceholder: boolean
): Promise<{ subject: string; source: string } | null> {
  if (subject) return { subject, source: "from --subject" }
  const { tasksDir } = createDefaultTaskStore()
  const auditSubject = await recoverSubjectFromAuditLogs(taskId, tasksDir)
  if (auditSubject) return { subject: auditSubject, source: "recovered from audit log" }
  if (allowPlaceholder)
    return { subject: `Task #${taskId}`, source: "using task ID as placeholder" }
  return null
}

export async function ensureFileBackedTask({
  sessionId,
  taskId,
  filterCwd,
  subject,
  description,
  activeForm,
  status = "in_progress",
  allowPlaceholderSubject = false,
}: EnsureFileBackedTaskOptions): Promise<boolean> {
  if (!(await isTaskMissing(sessionId, taskId, filterCwd))) return false

  const resolved = await resolveTaskSubject(taskId, subject, allowPlaceholderSubject)
  if (!resolved) return false

  // Check subject collision with existing incomplete tasks
  const existing = await readTasks(sessionId)
  const incomplete = existing.filter((t) => isIncompleteTaskStatus(t.status))
  if (findCollidingTask(resolved.subject, incomplete, taskId)) return false

  const stubTask = buildStubTask(taskId, resolved.subject, { description, activeForm, status })
  const storeKey = await resolveLegacyTaskStoreKey(sessionId, filterCwd ?? process.cwd())
  await withInProgressReservation(
    taskId,
    "pending",
    status,
    async () => {
      await writeTask(storeKey, stubTask, filterCwd ?? process.cwd())
      await writeAudit(storeKey, {
        timestamp: new Date().toISOString(),
        taskId,
        action: "create",
        newStatus: stubTask.status,
        subject: resolved.subject,
      })
    },
    { filterCwd, storeKey }
  )

  console.log(`  ℹ️  Task #${taskId} not in file store — created stub (${resolved.source})`)
  return true
}

import { validateTransition } from "./task-transitions.ts"
import { withInProgressReservation } from "./task-wip-limit.ts"

export { validateTransition }

/**
 * Check whether the git working tree is clean (no uncommitted or untracked files).
 * Returns true when `git status --porcelain` produces no output.
 * Also returns true when not in a git repo or git is unavailable — there's
 * no repository to protect, so the guard should be relaxed.
 */
export function isGitWorkingTreeClean(cwd?: string): boolean {
  try {
    const proc = getGitClient().runSync(["status", "--porcelain"], {
      cwd: cwd ?? process.cwd(),
    })
    // Non-zero exit = not a git repo or git unavailable → treat as clean
    if (proc.exitCode !== 0) return true
    return proc.stdout.trim() === ""
  } catch {
    return true
  }
}

/**
 * Validate that completing a task won't leave zero incomplete tasks in the session.
 * Returns an error string if blocked, null if allowed.
 */
/**
 * Whether completing `taskId` would empty the queue.
 *
 * Advisory only — see the note in {@link updateStatus}. Kept because "the queue is about to be
 * empty" is worth reporting; it just must not refuse the completion.
 */
export function completingEmptiesQueue(
  taskId: string,
  allTasks: Array<{ id: string; status: string }>
): boolean {
  return !allTasks.some((t) => t.id !== taskId && isIncompleteTaskStatus(t.status))
}

function applyTaskTimestamps(
  task: Task,
  newStatus: Task["status"],
  nowIso: string,
  nowMs: number
): void {
  if (task.startedAt === undefined) task.startedAt = null
  if (task.completedAt === undefined) task.completedAt = null
  if (newStatus === "in_progress") task.startedAt = nowMs
  if (newStatus !== "completed") {
    task.completedAt = null
    task.completionTimestamp = undefined
    task.completionEvidence = undefined
  }
  if (newStatus === "completed") {
    task.completedAt = nowMs
    if (!task.completionTimestamp) task.completionTimestamp = nowIso
  }
}

export function applyStatusTransition(
  task: Task,
  newStatus: Task["status"],
  nowIso = new Date().toISOString(),
  nowMs = Date.now()
): void {
  const error = validateTransition(task.status, newStatus)
  if (error) throw new Error(error)

  if (task.status === "in_progress" && task.statusChangedAt) {
    const elapsed = nowMs - new Date(task.statusChangedAt).getTime()
    task.elapsedMs = (task.elapsedMs ?? 0) + Math.max(0, elapsed)
  }

  task.status = newStatus
  task.statusChangedAt = nowIso
  applyTaskTimestamps(task, newStatus, nowIso, nowMs)
}

export interface TaskMutationContext {
  filterCwd?: string
  tasksDir?: string
}

export interface TaskMutationResult {
  task: Task
  oldStatus: Task["status"]
  action: "field_update" | "status_change"
  evidence?: string
}

/** Persist task data and its audit entry in the same caller-selected store. */
async function persistTaskMutation(
  storeKey: TaskStoreKey,
  result: TaskMutationResult,
  { filterCwd, tasksDir }: TaskMutationContext
): Promise<TaskMutationResult> {
  const { task, oldStatus, action, evidence } = result
  await writeTask(storeKey, task, filterCwd ?? process.cwd(), tasksDir)
  await finishTaskDeadline(task)
  await writeAudit(
    storeKey,
    {
      timestamp: new Date().toISOString(),
      taskId: task.id,
      action,
      oldStatus,
      newStatus: task.status,
      evidence,
      subject: task.subject,
      ...(task.deadlineId ? { deadlineId: task.deadlineId } : {}),
    },
    tasksDir
  )
  return result
}

export async function updateStatus(
  sessionId: string | TaskStoreKey,
  taskId: string,
  newStatus: Task["status"],
  options: TaskMutationContext & {
    evidence?: string
    verifyText?: string
    skipLastTaskGuard?: boolean
    /** Skip the project in-progress cap. Only for transient hops (see {@link completeTaskWithAutoTransition}). */
    skipWipLimit?: boolean
  } = {}
): Promise<TaskMutationResult> {
  const { evidence, verifyText } = options
  const { storeKey, task } = await resolveTaskAddress(taskId, sessionId, options)

  if (verifyText) {
    const verifyError = verifyTaskSubject(task.subject, verifyText)
    if (verifyError) throw new Error(verifyError)
  }

  // Last-task-standing is advisory, not a rejection. Refusing the completion made this rule and
  // `pretooluse-require-tasks` (which needs an open task before Bash/Edit/Write) compose into a
  // ratchet: no legal transition ends with an empty queue, so the only way to close the final
  // task is to invent a successor. Two sessions did exactly that today — 8 rejections in one and
  // several in the other — and some of those successors exist only to satisfy the gate, which
  // means the task store now holds fabricated rows that its own dashboard totals count.
  //
  // The invariant worth protecting is about session end, not about each completion, and the stop
  // gates already own it (clean-git-state and the unpushed-commits handoff). The nudge survives
  // where it is actually useful: `taskQueueHint` tells the caller the queue is empty in the very
  // board returned by the task tools.

  const oldStatus = task.status

  const persist = async () => {
    const now = new Date().toISOString()
    applyStatusTransition(task, newStatus, now)
    if (newStatus === "completed" && evidence) {
      task.completionEvidence = evidence
      task.completionTimestamp = now
    }
    return persistTaskMutation(
      storeKey,
      { task, oldStatus, action: "status_change", evidence },
      options
    )
  }
  if (options.skipWipLimit) return persist()
  return withInProgressReservation(taskId, oldStatus, newStatus, persist, { ...options, storeKey })
}

/**
 * Complete a task, auto-transitioning through in_progress if it's still pending.
 * This is the canonical path for "force-complete regardless of current status".
 *
 * The pending → completed shortcut is regulated, not silent: it requires the
 * `taskAutoTransition` setting AND completion evidence, and it still steps through
 * `in_progress` so both transitions are written to the audit log. A task already
 * in `in_progress` completes normally (no extra evidence requirement), so only
 * the phantom-prone jump is gated.
 */
export async function completeTaskWithAutoTransition(
  sessionId: string | TaskStoreKey,
  taskId: string,
  options: TaskMutationContext & {
    evidence?: string
    verifyText?: string
    skipLastTaskGuard?: boolean
  } = {}
): Promise<TaskMutationResult> {
  const { filterCwd, tasksDir } = options

  const { task, storeKey } = await resolveTaskAddress(taskId, sessionId, options)
  if (task.status === "pending") {
    const settings = await readSwizSettings()
    const refusal = pendingCompletionRefusal(settings.taskAutoTransition, options.evidence)
    if (refusal === "auto-transition-disabled") {
      throw new Error(
        `Cannot complete task ${taskId}: status is "pending". ` +
          `Task auto-transition is disabled — transition to in_progress first.`
      )
    }
    if (refusal === "missing-evidence") {
      throw new Error(
        `Cannot auto-complete task ${taskId}: it is still "pending" with no evidence of work. ` +
          `Transition it to in_progress and do the work, or supply completion evidence ` +
          `(commit:<sha>, pr:<url>, file:<path>, test:<result>, or note:<why>).`
      )
    }
    // Transient hop on the way to completed — it never widens the WIP front, so the
    // project in-progress cap must not refuse a completion that is already evidenced.
    await updateStatus(storeKey, taskId, "in_progress", { filterCwd, tasksDir, skipWipLimit: true })
  }
  return updateStatus(storeKey, taskId, "completed", options)
}

// ─── State update ─────────────────────────────────────────────────────────────

export async function applyStateUpdate(targetState: string, cwd: string): Promise<void> {
  if (!PROJECT_STATES.includes(targetState as ProjectState)) {
    throw new Error(`Invalid state: "${targetState}"\nValid states: ${PROJECT_STATES.join(", ")}`)
  }
  const state = targetState as ProjectState
  const current = await readProjectState(cwd)
  if (current) {
    const allowed = STATE_TRANSITIONS[current]
    if (!allowed.includes(state) && current !== state) {
      throw new Error(
        `Invalid transition: ${current} → ${state}\nAllowed from ${current}: ${allowed.join(", ")}`
      )
    }
  }
  await writeProjectState(cwd, state)
  const from = current && current !== state ? `${current} → ` : ""
  console.log(`  project state: ${from}${state}`)
}

// ─── Push pre-flight task-state validation ────────────────────────────────────

/**
 * Pure core: inspect a list of incomplete tasks and return an error string if
 * the push pre-flight requirements are not met (≥1 in_progress + ≥1 pending).
 * Returns null when the state is valid or when there are no tasks at all
 * (skip check — not in a task-tracked session).
 */
export function checkPushPreFlightTaskState(
  incomplete: ReadonlyArray<{ task: { status: string } }>
): string | null {
  if (incomplete.length === 0) return null

  const hasInProgress = incomplete.some(({ task }) => task.status === "in_progress")
  const hasPending = incomplete.some(({ task }) => task.status === "pending")

  if (!hasInProgress) {
    return (
      "Push pre-flight: no in_progress task.\n" +
      "Transition a task to in_progress before pushing:\n" +
      "  swiz tasks status <id> in_progress"
    )
  }
  if (!hasPending) {
    return (
      "Push pre-flight: no pending task.\n" +
      "Create a next-step pending task (e.g. 'Verify CI') before pushing:\n" +
      "  swiz tasks create 'Verify CI passes'"
    )
  }
  return null
}

/**
 * Validate that task state is ready for push or verify operations.
 * Reads incomplete tasks for the project CWD and delegates to
 * checkPushPreFlightTaskState for the actual logic.
 */
export async function validatePushPreFlightTaskState(filterCwd?: string): Promise<string | null> {
  const incomplete = await collectIncompleteTasks(filterCwd)
  return checkPushPreFlightTaskState(incomplete)
}

// ─── Task field update ────────────────────────────────────────────────────────

/** Update an existing task without emitting transport-specific output. */
export async function writeTaskUpdate(
  sessionId: string | TaskStoreKey,
  taskId: string,
  task: Task,
  newStatus?: Task["status"],
  options: TaskMutationContext = {}
): Promise<TaskMutationResult> {
  const { storeKey } = await resolveTaskAddress(taskId, sessionId, options)
  const oldStatus = task.status
  const persist = async () => {
    if (newStatus) applyStatusTransition(task, newStatus)
    return persistTaskMutation(
      storeKey,
      { task, oldStatus, action: newStatus ? "status_change" : "field_update" },
      options
    )
  }
  return withInProgressReservation(taskId, oldStatus, newStatus ?? oldStatus, persist, {
    ...options,
    storeKey,
  })
}

/** Typed callers have already resolved ownership: never repeat a cross-store lookup. */
async function resolveTaskAddress(
  taskId: string,
  address: string | TaskStoreKey,
  { filterCwd, tasksDir }: TaskMutationContext
) {
  if (typeof address === "string") {
    return resolveTaskById(taskId, address, filterCwd, tasksDir)
  }
  const task = (await readTaskStore(address, tasksDir)).find((candidate) => candidate.id === taskId)
  if (!task) throw new Error(`Task #${taskId} not found in the resolved ${address.kind} store.`)
  return { task, storeKey: address }
}
