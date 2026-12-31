/** Pair successful Swiz issue filings with the Stop feedback that prompted them. */
import { z } from "zod"
import { shellCommandFromInput } from "../tool-matchers.ts"
import { parseAssistantToolBlocks, successfulToolResults } from "../transcript-summary.ts"
import { type IssueFiling, issueFilings } from "../utils/github-issue-filing.ts"
import { SWIZ_REPO } from "../utils/inline-hook-helpers.ts"
import { tryParseJsonLine } from "../utils/jsonl.ts"
import { reverseJsonlLines } from "../utils/jsonl-reverse.ts"
import { escapeRegex, extractCodexExecCommands } from "../utils/shell-patterns.ts"
import type { ToolBlock } from "./github-tool-result.ts"
import { StopReportComments } from "./stop-report-comments.ts"

const ISSUE_URL = `https://github.com/${SWIZ_REPO}/issues/`
const ISSUE_URL_RE = new RegExp(`${escapeRegex(ISSUE_URL)}\\d+`, "g")
const PUSH_HOOKS = ["stop-git-status", "stop-ship-checklist"]

const MCP_ISSUE_TOOL_RE = /(?:^|__)(?:issue_write|create_issue)$/
const mcpIssueSchema = z.object({
  method: z.literal("create").optional(),
  owner: z.string(),
  repo: z.string(),
  title: z.string(),
  body: z.string().optional(),
})

/** The text of a Stop block that reached the agent, as Claude and then Codex record it. */
export const deliveredBlockSchema = z.union([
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
  return issueFilings(shellCommandFromInput(input))
}

export function namesHook(text: string, hook: string): boolean {
  return new RegExp(`(?<![\\w-])${escapeRegex(hook)}(?![\\w-])`).test(text)
}

type Results = Map<string, { text: string; at: number }>
type Filing = { url: string; text?: string }

/** An ID-only result may be an object or an encoded string in a Codex output block. */
function relevantResult(text: string): boolean {
  return text.includes(ISSUE_URL) || /[,{]\s*\\?"id\\?"\s*:\s*\\?"?\d+/.test(text)
}

function* creations(block: ToolBlock, output: string): Generator<Filing> {
  // `gh issue create` prints the new issue last, after any lookup in the same command.
  const url = output.match(ISSUE_URL_RE)?.at(-1)
  if (!url) return
  for (const { repository, text } of toolFilings(block)) {
    if (!repository || repository === SWIZ_REPO) yield { text, url }
  }
}

function* swizFilings(line: string, results: Results, comments: StopReportComments, at: number) {
  for (const block of parseAssistantToolBlocks(line)) {
    const id = block.id ?? ""
    const output = results.get(id)
    if (!output) continue
    results.delete(id)
    const comment = comments.observe(block, output, at)
    if (comment) yield { url: comment }
    else yield* creations(block, output.text)
  }
}

const entryScope = z.object({
  type: z.string(),
  sessionId: z.string().optional(),
  session_id: z.string().optional(),
  payload: z.object({ id: z.string().optional() }).optional(),
})

function scope(line: string, session?: string) {
  if (!session || !line.includes("session")) return "read"
  const entry = entryScope.safeParse(tryParseJsonLine(line)).data
  if (!entry) return "skip"
  if (entry.type === "session_meta") return entry.payload?.id === session ? "start" : "foreign"
  const id = entry.sessionId ?? entry.session_id
  return id && id !== session ? "skip" : "read"
}

function recordKind(line: string) {
  if (line.includes('"session_meta"')) return "metadata"
  if (line.includes('"tool_result"') || line.includes('_call_output"')) {
    return relevantResult(line) ? "result" : null
  }
  if (/"(?:tool_use|custom_tool_call|function_call)"/.test(line)) {
    return /issue/i.test(line) ? "call" : null
  }
  if (line.includes("Stop hook feedback:") || line.includes("<hook_prompt ")) return "prompt"
  return null
}

function collectResults(line: string, results: Results, at: number): void {
  for (const { id, text } of successfulToolResults(line)) {
    if (relevantResult(text)) results.set(id, { text, at })
  }
}

/** Retain only prompts and filings. Issue metadata can precede or follow the write. */
async function readEvidence(path: string, comments: StopReportComments, session?: string) {
  const results: Results = new Map()
  const entries: Array<string | Filing> = []
  const file = Bun.file(path)
  const { size } = await file.stat()
  let at = 0
  for await (const line of reverseJsonlLines(file, size)) {
    const kind = recordKind(line)
    if (!kind) continue
    at++
    const boundary = scope(line, session)
    if (boundary === "foreign") return []
    if (boundary === "start") break
    if (boundary === "skip") continue
    if (kind === "prompt") {
      const prompt = deliveredBlockSchema.safeParse(tryParseJsonLine(line)).data
      if (prompt) entries.push(prompt)
    } else if (kind === "result") {
      collectResults(line, results, at)
    } else if (results.size) {
      entries.push(...swizFilings(line, results, comments, at))
    }
  }
  return entries
}

interface Report {
  hook: string
  url: string
  pushRange?: string
}

/** Only the preceding delivered prompt can bind an issue to a particular outgoing range. */
function precedingBlock(prompt: string, pending: Map<string, string>): Report[] {
  const range = prompt.match(/Push blocked ([a-f0-9]{12}\.\.[a-f0-9]{12}\/[a-f0-9]+) because /)?.[1]
  const reports: Report[] = []
  for (const [hook, url] of pending) {
    if (!range) reports.push({ hook, url })
    else if (namesHook(prompt, hook)) reports.push({ hook, url, pushRange: range })
  }
  pending.clear()
  return reports
}

/** Newest first: result, then call, then the Stop that asked for the report. */
export async function* stopReportEvidence(
  path: string,
  hooks: string[],
  session?: string
): AsyncGenerator<Report> {
  const comments = new StopReportComments()
  const pending = new Map<string, string>()
  for (const entry of await readEvidence(path, comments, session)) {
    if (typeof entry === "string") {
      yield* precedingBlock(entry, pending)
      continue
    }
    const { url, text } = entry
    for (const hook of hooks) {
      const named = text === undefined ? comments.matches(url, hook) : namesHook(text, hook)
      if (!named) continue
      if (!PUSH_HOOKS.includes(hook)) yield { hook, url }
      else if (!pending.has(hook)) pending.set(hook, url)
    }
  }
  // Older transcripts may have a filing without Stop feedback. It cannot identify a push.
  for (const [hook, url] of pending) yield { hook, url }
}

export async function reportedPushIssue(
  path: string,
  session?: string
): Promise<{ key: string; url: string } | undefined> {
  for await (const report of stopReportEvidence(path, PUSH_HOOKS, session)) {
    if (report.pushRange) return { key: report.pushRange, url: report.url }
  }
  return undefined
}
