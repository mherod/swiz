/** Evidence that this session posted a reproduction on an open Swiz issue. */
import { z } from "zod"
import { shellCommandFromInput } from "../tool-matchers.ts"
import { githubCliCommands } from "../utils/github-issue-filing.ts"
import { githubIssueTargets } from "../utils/github-issue-targets.ts"
import { SWIZ_REPO } from "../utils/inline-hook-helpers.ts"
import { extractCodexExecCommands } from "../utils/shell-patterns.ts"
import {
  connectorCall,
  type GithubCall,
  githubReply,
  type ToolBlock,
} from "./github-tool-result.ts"

type Operation = "issue" | "comments" | "post"
interface Request {
  operation: Operation
  url: string
  body?: string
}

const issueBase = `https://github.com/${SWIZ_REPO}/issues/`
const object = z.record(z.string(), z.unknown())

function shellRequest(command: string): Request | undefined {
  const commands = githubCliCommands(command)
  const gh = commands[0]
  if (commands.length !== 1 || !gh || gh.words[0] !== "issue") return undefined
  const [target] = githubIssueTargets("Bash", { command })
  if (target?.repository !== SWIZ_REPO) return undefined
  const url = issueBase + target.number
  if (gh.words[1] === "view") return { operation: "issue", url }
  if (gh.words[1] !== "comment" || gh.args.some((arg) => /^--(?:edit|delete)-last/.test(arg))) {
    return undefined
  }
  return { operation: "post", url }
}

function connectorOperation(name: string, method: unknown): Operation | undefined {
  if (name.endsWith("_issue_read")) {
    if (method === "get") return "issue"
    if (method === "get_comments") return "comments"
  }
  if (/_(?:fetch|get)_issue$/.test(name)) return "issue"
  if (/_(?:fetch|list)_issue_comments$/.test(name)) return "comments"
  if (/_(?:add_issue_comment|add_comment_to_issue)$/.test(name)) return "post"
  return undefined
}

function consistentTarget(input: GithubCall["input"], number: string): boolean {
  const repos = [input.repository_full_name, input.repo_full_name]
  if (input.owner || input.repo) repos.push(`${String(input.owner)}/${String(input.repo)}`)
  return (
    repos.every((repo) => repo == null || String(repo).toLowerCase() === SWIZ_REPO) &&
    [input.pr_number, input.issue_number].every((id) => id == null || String(id) === number)
  )
}

function connectorRequest({ name, input }: GithubCall): Request | undefined {
  const operation = connectorOperation(name, input.method)
  const [target] = githubIssueTargets(name, input)
  if (!operation || target?.repository !== SWIZ_REPO || !consistentTarget(input, target.number))
    return undefined
  const body = input.comment ?? input.body
  if (operation === "post" && (typeof body !== "string" || !body.trim())) return undefined
  return {
    operation,
    url: issueBase + target.number,
    body: typeof body === "string" ? body : undefined,
  }
}

function requestFor(block: ToolBlock): Request | undefined {
  const connector = connectorCall(block)
  if (connector) return connectorRequest(connector)
  if (block.name === "exec" || block.name === "functions.exec") {
    const commands = extractCodexExecCommands(block.input?.code ?? block.input?.input ?? "")
    return commands.length === 1 ? shellRequest(commands[0]!) : undefined
  }
  return shellRequest(shellCommandFromInput(block.input))
}

function matchesIssue(issue: Record<string, unknown>, url: string): boolean {
  return (
    !issue.pull_request &&
    (issue.html_url ?? issue.url) === url &&
    [issue.issue_number, issue.number].every(
      (id) => id === undefined || issueBase + String(id) === url
    )
  )
}

/** A newer closed or renamed issue supersedes an earlier open snapshot. */
function openTitle(value: unknown, url: string): string | null {
  const wrapper = object.safeParse(value).data
  if (!wrapper) return null
  if (wrapper.issue && wrapper.url && wrapper.url !== url) return null
  const issue = object.safeParse(wrapper.issue ?? value).data
  if (!issue || !matchesIssue(issue, url)) return null
  if (String(issue.state).toLowerCase() !== "open") return null
  return typeof issue.title === "string" ? issue.title : null
}

function commentEntries(value: unknown, url: string): unknown[] {
  if (Array.isArray(value)) return value
  const wrapper = object.safeParse(value).data
  if (wrapper?.url && wrapper.url !== url) return []
  return Array.isArray(wrapper?.comments) ? wrapper.comments : []
}

function commentLink(value: unknown, url: string): string | undefined {
  const comment = object.safeParse(value).data ?? {}
  const link = comment.html_url ?? comment.url ?? value
  if (typeof link !== "string" || !link.startsWith(`${url}#issuecomment-`)) return undefined
  const id = link.slice(url.length + "#issuecomment-".length)
  if (!/^[1-9]\d*$/.test(id) || (comment.id !== undefined && String(comment.id) !== id))
    return undefined
  return link
}

/** Scan newest first. An ID-only response needs a later readback of that exact comment. */
export class StopReportComments {
  private readonly titles = new Map<string, string | null>()
  private readonly readbacks = new Map<string, { body?: string; at: number }>()

  private readComments(value: unknown, url: string, at: number): void {
    for (const entry of commentEntries(value, url)) {
      const link = commentLink(entry, url)
      if (!link || this.readbacks.has(link)) continue
      const body = object.safeParse(entry).data?.body
      this.readbacks.set(link, { at, body: typeof body === "string" ? body : undefined })
    }
  }

  private postedLink(value: unknown, request: Request, resultAt: number): string | undefined {
    const result = object.safeParse(value).data ?? {}
    if (request.body && result.body !== undefined && result.body !== request.body) return undefined
    const direct = commentLink(value, request.url)
    if (direct || result.url || result.html_url) return direct
    return this.readbackLink(result.id, request, resultAt)
  }

  private readbackLink(id: unknown, request: Request, resultAt: number): string | undefined {
    const link = `${request.url}#issuecomment-${String(id)}`
    const read = this.readbacks.get(link)
    // A smaller reverse position means the read started after the write returned.
    if (!read || read.at >= resultAt) return undefined
    return read.body === undefined || read.body === request.body ? link : undefined
  }

  observe(block: ToolBlock, output: { text: string; at: number }, at: number): string | undefined {
    const request = requestFor(block)
    if (!request) return undefined
    const value = githubReply(output.text)
    const { operation, url } = request
    if (operation === "post") return this.postedLink(value, request, output.at)
    if (operation === "issue" && !this.titles.has(url)) {
      this.titles.set(url, openTitle(value, url))
    }
    this.readComments(value, url, at)
    return undefined
  }

  matches(link: string, hook: string): boolean {
    const title = this.titles.get(link.slice(0, link.indexOf("#")))
    return title === hook || !!title?.startsWith(`${hook}:`)
  }
}
