/** Pair successful Swiz issue filings with the Stop feedback that prompted them. */
import { z } from "zod"
import { shellCommandFromInput } from "../tool-matchers.ts"
import { parseAssistantToolBlocks, successfulToolResults } from "../transcript-summary.ts"
import { type IssueFiling, issueFilings } from "../utils/github-issue-filing.ts"
import { SWIZ_REPO } from "../utils/inline-hook-helpers.ts"
import { tryParseJsonLine } from "../utils/jsonl.ts"
import { reverseJsonlLines } from "../utils/jsonl-reverse.ts"
import { escapeRegex, extractCodexExecCommands } from "../utils/shell-patterns.ts"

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
  return issueFilings(shellCommandFromInput(input))
}

export function namesHook(text: string, hook: string): boolean {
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

function swizFilings(line: string, issueByCall: Map<string, string>) {
  if (!issueByCall.size || !/issue/i.test(line)) return []
  return parseAssistantToolBlocks(line).flatMap((block) => {
    const id = block.id ?? ""
    const url = issueByCall.get(id)
    if (!url) return []
    issueByCall.delete(id)
    return toolFilings(block)
      .filter(({ repository }) => !repository || repository === SWIZ_REPO)
      .map(({ text }) => ({ text, url }))
  })
}

interface Report {
  hook: string
  url: string
  pushRange?: string
}

/** Only the preceding delivered prompt can bind an issue to a particular outgoing range. */
function precedingBlock(line: string, pending: Map<string, string>): Report[] {
  if (!line.includes("Stop hook feedback:") && !line.includes("<hook_prompt ")) {
    return []
  }
  const prompt = deliveredBlockSchema.safeParse(tryParseJsonLine(line)).data
  if (!prompt) return []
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
export async function* stopReportEvidence(path: string, hooks: string[]): AsyncGenerator<Report> {
  const issueByCall = new Map<string, string>()
  const pending = new Map<string, string>()
  const file = Bun.file(path)
  const { size } = await file.stat()
  for await (const line of reverseJsonlLines(file, size)) {
    if (pending.size) yield* precedingBlock(line, pending)
    noteIssueLinks(line, issueByCall)
    for (const { text, url } of swizFilings(line, issueByCall)) {
      for (const hook of hooks) {
        if (!namesHook(text, hook)) continue
        if (!PUSH_HOOKS.includes(hook)) yield { hook, url }
        else if (!pending.has(hook)) pending.set(hook, url)
      }
    }
  }
  // Older transcripts may have a filing without Stop feedback. It cannot identify a push.
  for (const [hook, url] of pending) yield { hook, url }
}

export async function reportedPushIssue(
  path: string
): Promise<{ key: string; url: string } | undefined> {
  for await (const report of stopReportEvidence(path, PUSH_HOOKS)) {
    if (report.pushRange) return { key: report.pushRange, url: report.url }
  }
  return undefined
}
