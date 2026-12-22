/**
 * Decides whether a session still has its own delivery to finish when it tries to stop:
 * a commit it made that is unpushed, or that is pushed and still needs its CI result.
 */

import { resolve } from "node:path"
import { z } from "zod"
import { git } from "./git-helpers.ts"
import type { StopHookInput } from "./schemas.ts"
import { sessionEditProjectKeys } from "./session-edit-identity.ts"
import { canonicalClaimPath } from "./session-file-claims.ts"
import { NO_PUSH_RE, PUSH_APPROVAL_PATTERNS } from "./transcript-push-gate.ts"
import { tryParseJsonLine } from "./utils/jsonl.ts"
import { readAllTranscriptLines } from "./utils/transcript.ts"

/** Commit hooks can reformat a file, which records the edit shortly after the commit. */
const COMMIT_HOOK_SLACK_MS = 5 * 60_000
const MAX_OUTGOING_COMMITS = 50

const runningTasksSchema = z.object({
  background_tasks: z.array(z.object({ status: z.string().optional() }).nullable()),
})

/**
 * True when the agent left something running that will wake it on completion, so stopping is only
 * a pause. Agents that do not report background tasks get no relief.
 */
export function hasRunningBackgroundTask(input: StopHookInput): boolean {
  const parsed = runningTasksSchema.safeParse(input)
  return parsed.success && parsed.data.background_tasks.some((task) => task?.status === "running")
}

const contentSchema = z.union([
  z.string().transform((text) => [text]),
  z.array(
    z.union([
      z.object({ type: z.literal("text"), text: z.string() }).transform((block) => block.text),
      z.any().transform(() => ""),
    ])
  ),
])

/** A prompt the user sent, either directly or queued while the agent was working. */
const userPromptSchema = z.union([
  z
    .object({
      type: z.literal("user"),
      isMeta: z.literal(false).optional(),
      isCompactSummary: z.literal(false).optional(),
      message: z.object({ content: contentSchema }),
    })
    .transform((entry) => entry.message.content),
  z
    .object({
      type: z.literal("attachment"),
      attachment: z.object({ type: z.literal("queued_command"), prompt: contentSchema }),
    })
    .transform((entry) => entry.attachment.prompt),
])

/** Text the user typed. Skill bodies, command output and notifications are excluded. */
function typedText(line: string): string {
  const parsed = userPromptSchema.safeParse(tryParseJsonLine(line))
  if (!parsed.success) return ""
  return parsed.data
    .map((text) => text.trim())
    .filter((text) => text && !text.startsWith("<"))
    .join("\n")
}

/** True when the user's latest word on pushing was not to. */
export function userDeclinedPush(lines: string[]): boolean {
  let declined = false
  for (const line of lines) {
    const text = typedText(line)
    if (!text) continue
    if (NO_PUSH_RE.test(text)) declined = true
    else if (PUSH_APPROVAL_PATTERNS.some((pattern) => pattern.test(text))) declined = false
  }
  return declined
}

interface CommitFiles {
  committedAt: number
  files: string[]
}

function parseCommits(log: string): CommitFiles[] {
  return log
    .split("\u001e")
    .filter(Boolean)
    .map((record) => {
      const [seconds, ...files] = record.split("\n").filter(Boolean)
      return { committedAt: Number(seconds) * 1000, files }
    })
}

/** The latest commit, plus any others not yet on the upstream branch. */
async function deliveryCommits(cwd: string): Promise<CommitFiles[]> {
  const log = ["-c", "core.quotePath=off", "log", "--format=%x1e%ct", "--name-only", "--no-renames"]
  const logs = await Promise.all([
    git([...log, "-1", "HEAD"], cwd),
    git([...log, `-${MAX_OUTGOING_COMMITS}`, "@{upstream}..HEAD"], cwd),
  ])
  return logs.flatMap(parseCommits)
}

/**
 * True when this session was the last to edit a file in one of those commits. This compares files
 * rather than commands, because commits and pushes often run through wrapper scripts.
 */
export async function sessionOwnsDelivery(cwd: string, sessionId: string): Promise<boolean> {
  const [root, commits, { getIssueStore }] = await Promise.all([
    git(["rev-parse", "--show-toplevel"], cwd),
    deliveryCommits(cwd),
    import("./issue-store.ts"),
  ])
  const store = getIssueStore()
  if (!root || store.isNoOp) return false

  const projectKeys = sessionEditProjectKeys(cwd)
  const ownEditAt = (path: string) =>
    Math.max(...projectKeys.map((key) => store.getSessionEditAt(key, sessionId, path) ?? 0))
  const peerEditedBetween = (path: string, from: number, to: number) =>
    projectKeys.some((key) =>
      store
        .listOtherSessionEditors(key, sessionId, path, from)
        .some((edit) => edit.updated_at <= to)
    )

  return commits.some(({ committedAt, files }) =>
    files.some((file) => {
      const path = canonicalClaimPath(resolve(root, file))
      const editedAt = ownEditAt(path)
      if (!editedAt || editedAt > committedAt + COMMIT_HOOK_SLACK_MS) return false
      return !peerEditedBetween(path, editedAt, committedAt)
    })
  )
}

/** Missing evidence never blocks a stop. */
export async function sessionMustFinishDelivery(input: StopHookInput): Promise<boolean> {
  const { cwd, session_id: sessionId, transcript_path: transcriptPath } = input
  if (!cwd || !sessionId) return false
  try {
    if (!(await sessionOwnsDelivery(cwd, sessionId))) return false
    return !transcriptPath || !userDeclinedPush(await readAllTranscriptLines(transcriptPath))
  } catch {
    return false
  }
}
