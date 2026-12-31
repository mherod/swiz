/**
 * The way out of a Stop block the agent cannot resolve: file a swiz issue about the hook that
 * raised it. The offer gets firmer when the same hook blocks again soon after.
 *
 * The transcript is the evidence. A report counts when the session ran a command that files an
 * issue naming the hook, and that call succeeded with a link to a swiz issue. It waives that hook
 * alone, for the rest of the session, so other findings still block.
 */

import { z } from "zod"
import { compactStopMessage, withStopNote } from "../stop-feedback.ts"
import { shellCommandFromInput } from "../tool-matchers.ts"
import { parseAssistantToolBlocks, successfulToolResults } from "../transcript-summary.ts"
import { type IssueFiling, issueFilings } from "../utils/github-issue-filing.ts"
import { SWIZ_REPO } from "../utils/inline-hook-helpers.ts"
import { tryParseJsonLine } from "../utils/jsonl.ts"
import { reverseJsonlLines } from "../utils/jsonl-reverse.ts"
import { escapeRegex, extractCodexExecCommands } from "../utils/shell-patterns.ts"
import { isBuiltInHook } from "./denial-report-guidance.ts"

/** Hook name to the issue that reported it. */
export type StopReports = Map<string, string>

/** These protect against exposed secrets and widened permissions. A person must clear them. */
const SECURITY_HOOKS = new Set(["stop-secret-scanner", "stop-workflow-permissions"])

/** Agents whose transcripts record tool results in a shape swiz can read. */
const REPORTING_AGENTS = new Set(["claude", "codex"])

const ISSUE_URL = `https://github.com/${SWIZ_REPO}/issues/`
const ISSUE_URL_RE = new RegExp(`${escapeRegex(ISSUE_URL)}\\d+`, "g")

const MCP_ISSUE_TOOL_RE = /(?:^|__)(?:issue_write|create_issue)$/
const mcpIssueSchema = z.object({
  method: z.literal("create").optional(),
  owner: z.string(),
  repo: z.string(),
  title: z.string(),
  body: z.string().optional(),
})

/** A second block from one hook this soon means the agent is stuck on it. */
const REPEAT_WINDOW_MS = 10 * 60_000

const datedEntrySchema = z.looseObject({
  timestamp: z.string().transform(Date.parse).pipe(z.number()),
})

/** The text of a Stop block that reached the agent, as Claude and then Codex record it. */
const deliveredBlockSchema = z.union([
  z
    .object({
      type: z.literal("user"),
      isMeta: z.literal(true),
      message: z.object({ content: z.string().startsWith("Stop hook feedback:") }),
    })
    .transform(({ message }) => message.content),
  z
    .object({
      type: z.literal("response_item"),
      payload: z.object({
        type: z.literal("message"),
        role: z.literal("user"),
        content: z.array(z.object({ text: z.string().startsWith("<hook_prompt ") })),
      }),
    })
    .transform(({ payload }) => payload.content.map(({ text }) => text).join("\n")),
])

export function stopHookName(file: string): string {
  return file.replace(/^.*[\\/]/, "").replace(/\.ts$/, "")
}

function canReport(hook: string): boolean {
  return isBuiltInHook(hook) && !SECURITY_HOOKS.has(hook)
}

type ToolBlock = ReturnType<typeof parseAssistantToolBlocks>[number]

function mcpFilings(input: ToolBlock["input"]): IssueFiling[] {
  const parsed = mcpIssueSchema.safeParse(input)
  if (!parsed.success) return []
  const { owner, repo, title, body = "" } = parsed.data
  return [{ repository: `${owner}/${repo}`.toLowerCase(), text: `${title}\n${body}` }]
}

function toolFilings({ name = "", input }: ToolBlock): IssueFiling[] {
  if (MCP_ISSUE_TOOL_RE.test(name)) return mcpFilings(input)
  if (name === "exec" || name === "functions.exec") {
    return extractCodexExecCommands(input?.code ?? input?.input ?? "").flatMap(issueFilings)
  }
  // Other tools have no command, so this finds nothing in them.
  return issueFilings(shellCommandFromInput(input))
}

function names(text: string, hook: string): boolean {
  return new RegExp(`(?<![\\w-])${escapeRegex(hook)}(?![\\w-])`).test(text)
}

/** Remember which successful calls returned a link to a swiz issue. */
function noteIssueLinks(line: string, issueByCall: Map<string, string>): void {
  if (!line.includes(ISSUE_URL)) return
  for (const { id, text } of successfulToolResults(line)) {
    // `gh issue create` prints the new issue last, after any lookup in the same command.
    const url = text.match(ISSUE_URL_RE)?.at(-1)
    if (url) issueByCall.set(id, url)
  }
}

/** The filings behind those links, with what each one says. */
function swizFilings(line: string, issueByCall: Map<string, string>) {
  if (!issueByCall.size || !/issue/i.test(line)) return []
  return parseAssistantToolBlocks(line).flatMap((block) => {
    const url = issueByCall.get(block.id ?? "")
    if (!url) return []
    return toolFilings(block)
      .filter(({ repository }) => !repository || repository === SWIZ_REPO)
      .map(({ text }) => ({ text, url }))
  })
}

/** Reads newest first, so a call's result is always seen before the call itself. */
async function findReports(transcriptPath: string, hooks: string[]): Promise<StopReports> {
  const reports: StopReports = new Map()
  const issueByCall = new Map<string, string>()
  const file = Bun.file(transcriptPath)
  const { size } = await file.stat()
  for await (const line of reverseJsonlLines(file, size)) {
    noteIssueLinks(line, issueByCall)
    for (const { text, url } of swizFilings(line, issueByCall)) {
      for (const hook of hooks) {
        if (!reports.has(hook) && names(text, hook)) reports.set(hook, url)
      }
    }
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
  const found = await Promise.all(paths.map((path) => findReports(path, hooks).catch(() => null)))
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
    if (text) for (const hook of hooks) if (names(text, hook)) repeated.add(hook)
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
  return withStopNote(message, `Cannot resolve it? File ${issue}, then stop.`)
}

/** Shown to the person when reports are the only reason the agent could stop. */
export function reportedStopMessage(reports: StopReports): string {
  const waived = [...reports].map(([hook, url]) => `\`${hook}\` (${url})`)
  return compactStopMessage(`Stop allowed. Reported to swiz: ${waived.join(", ")}`)
}
