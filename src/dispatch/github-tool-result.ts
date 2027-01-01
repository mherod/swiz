/** Read literal GitHub calls and their results as data. Never run code from a transcript. */
import { z } from "zod"
import type { parseAssistantToolBlocks } from "../transcript-summary.ts"
import { SWIZ_REPO } from "../utils/inline-hook-helpers.ts"
import { tryParseJsonLine } from "../utils/jsonl.ts"
import { codexToolCallSites } from "../utils/shell-patterns.ts"

export type ToolBlock = ReturnType<typeof parseAssistantToolBlocks>[number]
type Data = Record<string, unknown>
export interface GithubCall {
  name: string
  input: Data
  nested?: true
}
const record = z.record(z.string(), z.unknown())
const chunks = z.array(z.object({ type: z.enum(["text", "input_text"]), text: z.string() }))
const createTool = /^mcp__(?:codex_apps__github__?|github__)(?:issue_write|create_issue)$/
const issueBase = `https://github.com/${SWIZ_REPO}/issues/`

export function targetsSwiz(input: Data): boolean {
  const repos = [input.repository_full_name, input.repo_full_name]
  if (input.owner != null || input.repo != null)
    repos.push(`${String(input.owner)}/${String(input.repo)}`)
  if (input.repository_url != null) {
    repos.push(
      String(input.repository_url)
        .replace(/^https:\/\/(?:github\.com|api\.github\.com\/repos)\//i, "")
        .replace(/\/$/, "")
    )
  }
  const provided = repos.filter((repo) => repo != null)
  return (
    provided.length > 0 &&
    provided.every((repo) => typeof repo === "string" && repo.toLowerCase() === SWIZ_REPO)
  )
}

export function hookTitle(title: string | null | undefined, hook: string): boolean {
  return title === hook || !!title?.startsWith(`${hook}:`)
}

/** A completed exec cell can contain a status header and a separate JSON text block. */
function unwrapOutput(raw: unknown): unknown {
  if (typeof raw === "string") {
    const body = raw.replace(/^Script completed\r?\nWall time [^\n]*\nOutput:\s*/, "").trim()
    return tryParseJsonLine(body) ?? body
  }
  const parts = chunks.safeParse(raw).data
  if (!parts) return raw
  const values = parts.filter(
    (part) => !/^Script completed\r?\nWall time [^\n]*\nOutput:\s*$/.test(part.text)
  )
  return values.length === 1 ? unwrapOutput(values[0]!.text) : undefined
}

export function githubReply(text: string): unknown {
  const value = unwrapOutput(tryParseJsonLine(text) ?? text)
  const response = record.safeParse(value).data
  if (!response) return value
  if (response.isError || response.error) return undefined
  if (response.structuredContent) return response.structuredContent
  return Array.isArray(response.content) ? unwrapOutput(response.content) : response
}

/** Only a single awaited call whose own result is displayed can account for the output. */
function returnsCall(tokens: string[], start: number, end: number): boolean {
  const prefix = tokens.slice(0, start).join(" ")
  const suffix = tokens.slice(end).join(" ").replace(/ ?;$/, "")
  if (prefix === "text ( await") return suffix === ")"
  if (prefix === "text ( ( await") return suffix === ") . structuredContent )"
  const name = /^(?:const|let|var) (\w+) = await$/.exec(prefix)?.[1]
  if (!name) return false
  const printed = suffix.replace(/^; /, "")
  return [
    name,
    `${name} . structuredContent`,
    `${name} . structuredContent ? ? ${name} . content`,
    `${name} . structuredContent | | ${name} . content`,
  ].some((value) => printed === `text ( ${value} )`)
}

/** A plain multiline template is a string. Expressions stay outside the literal grammar. */
function literalArgument(token: string): string {
  if (!token.startsWith("`") || token.includes("${") || token.includes("\\")) return token
  return JSON.stringify(token.slice(1, -1))
}

function nestedConnector(code: string): GithubCall | undefined {
  const { tokens, calls } = codexToolCallSites(code)
  const call = calls[0]
  if (calls.length !== 1 || !call || tokens[call.argument] !== "{") return undefined
  const end = tokens.lastIndexOf("}")
  const start = tokens.indexOf("tools")
  if (tokens[end + 1] !== ")" || !returnsCall(tokens, start, end + 2)) return undefined
  try {
    const literal = tokens
      .slice(call.argument, end + 1)
      .map(literalArgument)
      .join(" ")
    const args = record.safeParse(Bun.JSON5.parse(literal))
    return args.success ? { name: call.name, input: args.data, nested: true } : undefined
  } catch {
    return undefined
  }
}

export function connectorCall(block: ToolBlock): GithubCall | undefined {
  const { name = "", input = {} } = block
  if (name.startsWith("mcp__")) return { name, input }
  if (name !== "exec" && name !== "functions.exec") return undefined
  const code = input.code ?? input.input
  return typeof code === "string" && code.includes("github_") ? nestedConnector(code) : undefined
}

/** REST responses can include the API and web URLs for the same issue. */
export function matchesIssueIdentity(data: Data, url: string): boolean {
  const api = url.replace("https://github.com/", "https://api.github.com/repos/")
  return (
    !data.pull_request &&
    (data.url == null || data.url === url || data.url === api) &&
    [data.html_url, data.display_url].every((value) => value == null || value === url) &&
    [data.number, data.issue_number].every((id) => id == null || issueBase + String(id) === url)
  )
}

function agreesWithIssue(data: Data, title: string, url: string): boolean {
  if (data.error || data.isError || !matchesIssueIdentity(data, url)) return false
  if (data.state != null && String(data.state).toLowerCase() !== "open") return false
  return [data.title, data.display_title].every((value) => value == null || value === title)
}

function issueReceipt(output: string) {
  const result = record.safeParse(githubReply(output)).data
  if (!result) return undefined
  const issue = "issue" in result ? record.safeParse(result.issue).data : result
  if (!issue) return undefined
  const url = issue.html_url ?? issue.url ?? result.url ?? result.display_url
  if (typeof url !== "string" || !url.startsWith(issueBase)) return undefined
  if (!/^[1-9]\d*$/.test(url.slice(issueBase.length))) return undefined
  return { issue, result, url }
}

function isCreation({ name, input }: GithubCall): boolean {
  return (
    createTool.test(name) &&
    targetsSwiz(input) &&
    (input.method === undefined || input.method === "create")
  )
}

/** A nested result must identify the created issue itself, even if the body links other issues. */
export function createdIssue(
  call: GithubCall,
  output: string
): { title: string; url: string } | undefined {
  const { title } = call.input
  if (typeof title !== "string" || !isCreation(call)) return undefined
  const receipt = issueReceipt(output)
  if (!receipt) return undefined
  const { issue, result, url } = receipt
  // Older direct issue_write responses contain only an ID and URL.
  const needsTitle = call.nested || call.name.startsWith("mcp__codex_apps__")
  if (needsTitle && (issue.title ?? result.title) !== title) return undefined
  if (!agreesWithIssue(result, title, url) || !agreesWithIssue(issue, title, url)) return undefined
  return { title, url }
}
