import { type ApiFlags, githubApiTarget } from "../gh-api-flags.ts"
import { isGithubRepoSlug } from "../git/remote-url.ts"
import { isShellTool, shellCommandFromInput } from "../tool-matchers.ts"
import { githubCliCommands } from "./github-issue-filing.ts"
import { extractCodexExecCommands } from "./shell-patterns.ts"

export interface IssueTarget {
  number: string
  /** A repository ID or an unscoped search cannot establish an owner/repo match offline. */
  repository: string | null
}

const githubIssueTool = /^mcp__(?:codex_apps__github__?|github__)(fetch|\w*issue\w*)$/i
const issueUrl = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\b/i
const repositoryUrl =
  /^https:\/\/(?:github\.com\/|api\.github\.com\/repos\/)([\w.-]+\/[\w.-]+)(?:[/?#]|$)/i
const restPath = /^(?:https:\/\/api\.github\.com)?\/?repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\b/i

function target(number: unknown, repo: unknown): IssueTarget[] {
  if (typeof number !== "string" && typeof number !== "number") return []
  const id = String(number).replace(/^#/, "")
  if (!/^[1-9]\d*$/.test(id)) return []
  const slug = typeof repo === "string" ? (repositoryUrl.exec(repo)?.[1] ?? repo) : ""
  const repository = isGithubRepoSlug(slug) ? slug.toLowerCase() : null
  return [{ number: id, repository }]
}

function searchTargets(query: string, repository: unknown): IssueTarget[] {
  const qualifiers = Array.from(query.matchAll(/(?:^|\s)repo:([\w.-]+\/[\w.-]+)/gi), (m) => m[1])
  const scopes = qualifiers.length ? qualifiers : [repository].flat()
  const terms = query.replace(/(?:^|\s)[\w-]+:\S+/g, " ").trim()
  if (!/^#?\d+$/.test(terms)) return []
  return scopes.length ? scopes.flatMap((repo) => target(terms, repo)) : target(terms, null)
}

function numberedMcpTargets(action: string, input: Record<string, unknown>): IssueTarget[] {
  const slug = input.repository_full_name ?? input.repo_full_name ?? input.repository_url
  if (action === "search_issues" && typeof input.query === "string")
    return searchTargets(input.query, slug)
  const number = input.issue_number ?? (action === "add_comment_to_issue" ? input.pr_number : null)
  return target(number, slug ?? [input.owner, input.repo].join("/"))
}

function mcpTargets(name: string, input: Record<string, unknown>): IssueTarget[] {
  const action = githubIssueTool.exec(name)?.[1]?.toLowerCase()
  if (!action) return []
  if (action !== "fetch") return numberedMcpTargets(action, input)
  if (typeof input.url !== "string") return []
  const url = issueUrl.exec(input.url)
  return url ? target(url[2], url[1]) : endpointTargets(input.url)
}

function apiFields(flags: ApiFlags): Map<string, string> {
  const fields = new Map<string, string>()
  for (const field of [...(flags.field ?? []), ...(flags["raw-field"] ?? [])]) {
    const equals = field.indexOf("=")
    if (equals > 0) fields.set(field.slice(0, equals), field.slice(equals + 1))
  }
  return fields
}

/** Support literal and variable-bound repository(...){ issue(number:...) } queries. */
function graphTargets(fields: Map<string, string>): IssueTarget[] {
  const query = fields.get("query") ?? ""
  const value = (arg: string) =>
    arg.startsWith("$") ? fields.get(arg.slice(1)) : arg.replaceAll('"', "")
  return query
    .split(/\brepository\s*\(/)
    .slice(1)
    .flatMap((selection) => {
      const operands = selection.slice(0, selection.indexOf(")"))
      const owner = /\bowner\s*:\s*("[\w.-]+"|\$\w+)/.exec(operands)?.[1]
      const name = /\bname\s*:\s*("[\w.-]+"|\$\w+)/.exec(operands)?.[1]
      const repo = owner && name ? [value(owner), value(name)].join("/") : null
      const issues = selection.matchAll(
        /\bissue(?:OrPullRequest)?\s*\(\s*number\s*:\s*(\d+|\$\w+)/g
      )
      return Array.from(issues).flatMap((match) => target(value(match[1]!), repo))
    })
}

function endpointTargets(
  endpoint: string,
  repository?: string,
  flags: ApiFlags = {}
): IssueTarget[] {
  if (endpoint === "graphql") return graphTargets(apiFields(flags))
  if (/^(?:https:\/\/api\.github\.com)?\/?search\/issues(?:\?|$)/.test(endpoint)) {
    const query = new URLSearchParams(endpoint.split("?")[1]).get("q") ?? apiFields(flags).get("q")
    return searchTargets(query ?? "", repository)
  }
  const path = restPath.exec(endpoint)
  if (!path) return []
  const [, owner, repo, number] = path
  if (/^[:{]/.test(owner!) && /^[:{]/.test(repo!)) {
    return repository ? target(number, repository) : []
  }
  return target(number, [owner, repo].join("/"))
}

function issueListTargets(args: string[], repository?: string): IssueTarget[] {
  if (!repository) return []
  const index = args.findIndex((arg) => arg === "-S" || arg === "--search")
  const query =
    index >= 0 ? args[index + 1] : args.find((arg) => arg.startsWith("--search="))?.slice(9)
  return searchTargets(query ?? "", repository)
}

function issueOperand(value: string, repository?: string): IssueTarget[] {
  const url = issueUrl.exec(value)
  if (url) return target(url[2], url[1])
  return repository ? target(value, repository) : []
}

function cliTargets(command: string): IssueTarget[] {
  if (!/\bgh\b/.test(command) || !/issue/i.test(command)) return []
  return githubCliCommands(command).flatMap(({ args, repository, words }) => {
    if (args[0] === "api") {
      const api = githubApiTarget(args)
      return api ? endpointTargets(api.endpoint, repository, api.flags) : []
    }
    const [subject, action, value] = words
    if (subject === "search" && action === "issues" && value)
      return searchTargets(value, repository)
    if (subject !== "issue") return []
    if (action === "list") return issueListTargets(args, repository)
    if (!value || /^(?:create|new|status)$/.test(action!)) return []
    return issueOperand(value, repository)
  })
}

/** Extract only numbered GitHub requests. Implicit checkout-local gh commands need no check. */
export function githubIssueTargets(name: string, input: Record<string, unknown>): IssueTarget[] {
  if (isShellTool(name)) return cliTargets(shellCommandFromInput(input))
  if (name === "exec" || name === "functions.exec") {
    const code = input.code ?? input.input
    return typeof code === "string" ? extractCodexExecCommands(code).flatMap(cliTargets) : []
  }
  return mcpTargets(name, input)
}
