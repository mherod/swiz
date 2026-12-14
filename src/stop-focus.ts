import type { StopHookInput } from "./schemas.ts"
import { sessionEditProjectKeys } from "./session-edit-identity.ts"
import { buildStopFocus, type StopFocus, stopFocus } from "./stop-urgency.ts"
import { createTaskStoreForHookPayload } from "./task-roots.ts"
import { collectSessionOwnedTaskIds } from "./tasks/session-task-ownership.ts"
import { mergeTaskStoresByRecency, readTaskStore } from "./tasks/task-repository.ts"
import { projectStoreKey, sessionStoreKey } from "./tasks/task-store-path.ts"
import {
  CURRENT_SESSION_USAGE_MAX_AGE_MS,
  collectSessionToolUsage,
  getCurrentSessionToolUsage,
  getRegisteredDispatchSessionLines,
  getTranscriptSummary,
  readCurrentSessionLines,
} from "./transcript-summary.ts"
import type { SessionFileEdit } from "./utils/session-file-ownership.ts"
import { extractUserMessage } from "./utils/transcript-user-message.ts"

/** Only the session's own queue and positively attributed shared tasks can supply focus. */
async function sessionTasks(input: StopHookInput, cwd: string, lines: string[], home?: string) {
  const sessionId = input.session_id
  if (typeof sessionId !== "string" || !sessionId) return []
  const { tasksDir } = createTaskStoreForHookPayload(input, home)
  const project = projectStoreKey(cwd)
  const owned = collectSessionOwnedTaskIds(lines)
  const [native, shared] = await Promise.all([
    sessionId === project.key ? [] : readTaskStore(sessionStoreKey(sessionId), tasksDir),
    owned.size ? readTaskStore(project, tasksDir) : [],
  ])
  return mergeTaskStoresByRecency(
    native,
    shared.filter((task) => owned.has(task.id))
  )
}

async function sessionLines(input: StopHookInput): Promise<string[]> {
  const cached =
    getRegisteredDispatchSessionLines(input) ?? getTranscriptSummary(input)?.sessionLines
  if (Array.isArray(cached)) return cached
  if (typeof input.transcript_path !== "string") return []
  return (await readCurrentSessionLines(input.transcript_path)) ?? []
}

function latestTurn(lines: string[]) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const message = extractUserMessage(lines[i]!)
    if (message)
      return {
        request: message.text,
        after: message.at,
        edits: collectSessionToolUsage(lines.slice(i + 1)).writtenFiles,
      }
  }
  return { request: "", after: null, edits: [] }
}

/** The session edit log also covers edits made through wrapped tools. */
async function observedEdits(cwd: string, sessionId?: string, after?: number | null) {
  if (!sessionId) return []
  const { getIssueStoreReader } = await import("./issue-store.ts")
  const reader = getIssueStoreReader()
  const since = Math.max(after ?? 0, Date.now() - CURRENT_SESSION_USAGE_MAX_AGE_MS)
  const groups = await Promise.all(
    sessionEditProjectKeys(cwd).map((key) =>
      reader.listSessionEdits<SessionFileEdit>(key, sessionId)
    )
  )
  return groups
    .flat()
    .filter((edit) => (edit.updated_at ?? 0) >= since)
    .map((edit) => edit.file_path)
}

function writtenFiles(input: StopHookInput, lines: string[]): string[] {
  const usage = getCurrentSessionToolUsage({
    _currentSessionToolUsage: input._currentSessionToolUsage,
  })
  const paths = usage?.writtenFiles ?? getTranscriptSummary(input)?.writtenFiles
  return Array.isArray(paths)
    ? paths.filter((path): path is string => typeof path === "string")
    : collectSessionToolUsage(lines).writtenFiles
}

/** Snapshot once, before any Stop check adds its own follow-up tasks. */
export async function readStopFocus(input: StopHookInput, home?: string): Promise<StopFocus> {
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd()
  const lines = (await sessionLines(input).catch(() => [])).slice(-500)
  const turn = latestTurn(lines)
  const [tasks, observed] = await Promise.all([
    sessionTasks(input, cwd, lines, home).catch(() => []),
    observedEdits(cwd, input.session_id, turn.after).catch(() => []),
  ])
  const edits = [...turn.edits, ...observed]
  return buildStopFocus({
    cwd,
    tasks,
    request: turn.request,
    // Session-wide summaries can include the task that preceded this request.
    writtenFiles: turn.request || edits.length ? edits : writtenFiles(input, lines),
  })
}

/** Isolate simultaneous daemon requests without forwarding task data to hook subprocesses. */
export async function withStopFocus<T>(input: StopHookInput, run: () => Promise<T>): Promise<T> {
  const focus = await readStopFocus(input).catch(() => undefined)
  return focus ? stopFocus.run(focus, run) : run()
}
