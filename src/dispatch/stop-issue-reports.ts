/**
 * The way out of a Stop block the agent cannot resolve: file a swiz issue about the hook that
 * raised it. The offer gets firmer when the same hook blocks again soon after.
 *
 * The transcript must show the session filed an issue naming the hook or posted a verified
 * comment on a matching open issue. Reports for an outgoing range belong to the Git check
 * shared by both gates. They never waive a whole hook.
 */

import { z } from "zod"
import { compactStopMessage, withStopNote } from "../stop-feedback.ts"
import { SWIZ_REPO } from "../utils/inline-hook-helpers.ts"
import { tryParseJsonLine } from "../utils/jsonl.ts"
import { reverseJsonlLines } from "../utils/jsonl-reverse.ts"
import { isBuiltInHook } from "./denial-report-guidance.ts"
import { deliveredBlockSchema, namesHook, stopReportEvidence } from "./stop-report-evidence.ts"

/** Hook name to the issue that reported it. */
export type StopReports = Map<string, string>

/** These protect against exposed secrets and widened permissions. A person must clear them. */
const SECURITY_HOOKS = new Set(["stop-secret-scanner", "stop-workflow-permissions"])

/** Agents whose transcripts record tool results in a shape swiz can read. */
const REPORTING_AGENTS = new Set(["claude", "codex"])

/** A second block from one hook this soon means the agent is stuck on it. */
const REPEAT_WINDOW_MS = 10 * 60_000

const datedEntrySchema = z.looseObject({
  timestamp: z.string().transform(Date.parse).pipe(z.number()),
})

export function stopHookName(file: string): string {
  return file.replace(/^.*[\\/]/, "").replace(/\.ts$/, "")
}

function canReport(hook: string): boolean {
  return isBuiltInHook(hook) && !SECURITY_HOOKS.has(hook)
}

async function findReports(
  transcriptPath: string,
  hooks: string[],
  session?: string
): Promise<StopReports> {
  const reports: StopReports = new Map()
  for await (const { hook, url, pushRange } of stopReportEvidence(transcriptPath, hooks, session)) {
    if (!pushRange && !reports.has(hook)) reports.set(hook, url)
    if (reports.size === hooks.length) break
  }
  return reports
}

/**
 * Issues this session filed against the hooks that are blocking it. Undefined when none of these
 * blocks can be escaped this way, which also means no block should offer it.
 */
export async function readStopReports(
  payload: Record<string, any>,
  agentId: string | null | undefined,
  files: string[]
): Promise<StopReports | undefined> {
  // A subagent's own calls are recorded apart from the session that started it.
  const paths = [payload.agent_transcript_path, payload.transcript_path].filter(
    (path) => typeof path === "string" && path
  )
  const hooks = [...new Set(files.map(stopHookName))].filter(canReport)
  // Unidentified callers are treated as Claude, as elsewhere in dispatch.
  if (!hooks.length || !REPORTING_AGENTS.has(agentId ?? "claude")) return undefined
  // An unreadable transcript proves nothing, so the block stands.
  const found = await Promise.all(
    paths.map((path) => findReports(path, hooks, payload.session_id).catch(() => null))
  )
  const readable = found.filter((reports) => reports !== null)
  return readable.length ? new Map(readable.flatMap((reports) => [...reports])) : undefined
}

/** The hooks named in Stop blocks delivered since `cutoff`, reading newest first. */
async function findRecentBlocks(
  transcriptPath: string,
  hooks: string[],
  cutoff: number
): Promise<Set<string>> {
  const repeated = new Set<string>()
  const file = Bun.file(transcriptPath)
  const { size } = await file.stat()
  for await (const line of reverseJsonlLines(file, size)) {
    const entry = datedEntrySchema.safeParse(tryParseJsonLine(line)).data
    if (!entry) continue
    if (entry.timestamp < cutoff) break
    const text = deliveredBlockSchema.safeParse(entry).data
    if (text) for (const hook of hooks) if (namesHook(text, hook)) repeated.add(hook)
  }
  return repeated
}

/**
 * Which of these hooks already blocked this agent a short while ago. The offer in each delivered
 * block names its hook, so the transcript shows them. An unreadable one counts as a first block.
 */
export async function repeatedStopHooks(
  payload: Record<string, any>,
  files: string[]
): Promise<Set<string>> {
  // Blocks on the session that started a subagent say nothing about the subagent.
  const path = payload.agent_transcript_path || payload.transcript_path
  if (typeof path !== "string" || !files.length) return new Set()
  const hooks = [...new Set(files.map(stopHookName))]
  return findRecentBlocks(path, hooks, Date.now() - REPEAT_WINDOW_MS).catch(() => new Set())
}

/**
 * Add the way out to a block that is about to be delivered. An agent that keeps hitting the same
 * hook is told to take it, unless only the shorter offer fits.
 */
export function offerStopReport(message: string, file: string, repeated = false): string {
  const hook = stopHookName(file)
  if (!canReport(hook)) return message
  const issue = `a public ${SWIZ_REPO} issue titled "${hook}: …"`
  if (repeated) {
    const demand = `Blocked again. If you cannot resolve this, you must file ${issue} now, then stop.`
    const demanded = withStopNote(message, demand)
    if (demanded !== message) return demanded
  }
  const offered = withStopNote(
    message,
    `Cannot resolve it? File ${issue} with \`gh issue create\`, then stop.`
  )
  if (offered !== message) return offered
  return withStopNote(
    message,
    `Cannot resolve it? Use \`gh issue create -R ${SWIZ_REPO}\` with title "${hook}: …".`
  )
}

/** Shown to the person when reports are the only reason the agent could stop. */
export function reportedStopMessage(reports: StopReports, failure?: string): string {
  const waived = [...reports].map(([hook, url]) => `\`${hook}\` (${url})`)
  const message = `Stop allowed. Reported to swiz: ${waived.join(", ")}`
  if (!failure || ![...reports.values()].some((url) => url.includes("#issuecomment-"))) {
    return compactStopMessage(message)
  }
  return compactStopMessage(failure, message)
}
