/** Recognise shell commands that operate on GitHub issues, including wrapped invocations. */

import { basename } from "node:path"
import { accountArgument } from "../github-repository-access.ts"
import { type ShellInvocation, shellInvocations } from "./dependency-commands.ts"
import { deliveryGithubArgs } from "./git-delivery-command.ts"
import { tokenizeShellSegment } from "./shell-patterns.ts"

export interface IssueFiling {
  /** Lower-case `owner/repo` named by the command. Undefined when `gh` works it out itself. */
  repository?: string
  /** Every argument, so a caller can look for words in the title or an inline body. */
  text: string
}

const REPOSITORY_FLAGS = ["-R", "--repo"]
const METHOD_FLAGS = ["-X", "--method"]
/** `gh api` sends a POST when given any of these without an explicit method. */
const API_FIELD_RE = /^(?:-[fF]|--(?:raw-)?field\b|--input\b)/
const ISSUES_ENDPOINT_RE =
  /^(?:https:\/\/api\.github\.com)?\/?repos\/([^/\s]+)\/([^/\s]+)\/issues\/?(?:\?.*)?$/i
const CREATE_ISSUE_MUTATION_RE = /\bcreateIssue\s*\(/
const RUNNER_WORDS = new Set(["run", "x", "exec", "dlx"])
const DELIVERY_ACCOUNT_FLAGS = ["--with-repo-account", "--with-active-account"]

/** Reads `-R x`, `-Rx`, `-R=x`, `--repo x` and `--repo=x`. */
function flagValue(args: string[], [short, long]: string[]): string | undefined {
  for (const [index, arg] of args.entries()) {
    if (arg === short || arg === long) return args[index + 1]
    if (arg.startsWith(`${long}=`)) return arg.slice(long!.length + 1)
    if (arg.startsWith(short!) && !arg.startsWith("--")) {
      return arg.slice(short!.length).replace(/^=/, "")
    }
  }
  return undefined
}

/** `gh` accepts `owner/repo`, `host/owner/repo` and a full URL. */
function repositorySlug(value: string | undefined): string | undefined {
  const parts = value
    ?.replace(/\/$/, "")
    .replace(/\.git$/, "")
    .split("/")
  return parts && parts.length > 1 ? parts.slice(-2).join("/").toLowerCase() : undefined
}

/** Command, subcommand and first operand. Never take a title, filter or body for the operand. */
function commandWords(args: string[]): string[] {
  const words: string[] = []
  for (let index = 0; index < args.length && words.length < 3; index++) {
    const arg = args[index]!
    if (
      /^(?:-R|--repo|-b|--body|-F|--body-file|--json|-q|--jq|-t|--template|--reason|-L|--limit)$/.test(
        arg
      )
    )
      index++
    else if (!arg.startsWith("-")) words.push(arg)
  }
  return words
}

function apiFiling(args: string[]): IssueFiling | null {
  const text = args.join("\n")
  if (args.includes("graphql")) return CREATE_ISSUE_MUTATION_RE.test(text) ? { text } : null
  const endpoint = args.map((arg) => ISSUES_ENDPOINT_RE.exec(arg)).find(Boolean)
  if (!endpoint) return null
  const method = flagValue(args, METHOD_FLAGS)?.toUpperCase()
  if (method ? method !== "POST" : !args.some((arg) => API_FIELD_RE.test(arg))) return null
  const [, owner = "", repo = ""] = endpoint
  // `repos/{owner}/{repo}` and `repos/:owner/:repo` mean the current repository.
  const inferred = /^[{:]/.test(owner)
  return { text, ...(!inferred && { repository: `${owner}/${repo}`.toLowerCase() }) }
}

function ghFiling({
  args,
  words: [command, action],
  repository,
}: GithubCliCommand): IssueFiling | null {
  if (command === "api") return apiFiling(args)
  if (command !== "issue" || (action !== "create" && action !== "new")) return null
  return { text: args.join("\n"), ...(repository && { repository }) }
}

function swizGhArguments(args: string[]): string[] | null {
  const [command, ...rest] = args
  if (command === "gh") {
    try {
      return accountArgument(rest).args
    } catch {
      // An invalid account in one invocation must not hide later commands.
      return null
    }
  }
  // This runs `gh issue create` itself, and spells the repository flag `-r`.
  if (command === "cross-repo-issue") {
    return ["issue", "create", ...rest.map((arg) => (arg === "-r" ? "-R" : arg))]
  }
  return null
}

/** `swiz ...`, or a checkout's entry point as in `bun run index.ts ...` and `bunx swiz ...`. */
function swizArguments(name: string, args: string[]): string[] | null {
  if (name === "swiz") return args
  if (!["bun", "bunx", "npx", "pnpm"].includes(name)) return null
  const entry = args.findIndex((arg) => !arg.startsWith("-") && !RUNNER_WORDS.has(arg))
  return ["swiz", "index.ts"].includes(basename(args[entry] ?? "")) ? args.slice(entry + 1) : null
}

/** The skills repository's launcher: `github-delivery.sh gh ...`, or the script behind it. */
function deliveryArguments(tokens: string[]): string[] | null {
  const script = tokens.findIndex((token) =>
    ["github-delivery.sh", "gh-for-repo.mjs"].includes(basename(token))
  )
  if (script < 0) return null
  const direct = basename(tokens[script]!) === "gh-for-repo.mjs"
  if (!direct && tokens[script + 1] !== "gh") return null
  const { args } = deliveryGithubArgs(tokens.slice(script + (direct ? 1 : 2)))
  if (!DELIVERY_ACCOUNT_FLAGS.includes(args[0] ?? "")) return args
  const child = args.slice(args.indexOf("--") + 1)
  return basename(child[0] ?? "") === "gh" ? child.slice(1) : null
}

/** The shared parser unwraps `env` and `command`, but not a wrapper with an operand of its own. */
function withoutTimeout(tokens: string[]): string[] {
  if (!["timeout", "gtimeout"].includes(basename(tokens[0] ?? ""))) return tokens
  const duration = tokens.findIndex(
    (token, index) =>
      /^\d[\d.]*[smhd]?$/.test(token) && !["-k", "--kill-after"].includes(tokens[index - 1]!)
  )
  return duration < 0 ? tokens : tokens.slice(duration + 1)
}

function ghArguments(command: string[]): string[] | null {
  const tokens = withoutTimeout(command)
  const [executable = "", ...args] = tokens
  const name = basename(executable)
  if (name === "gh") return args
  const swiz = swizArguments(name, args)
  return swiz ? swizGhArguments(swiz) : deliveryArguments(tokens)
}

function closesIssue(tokens: string[]): boolean {
  const [executable = "", ...args] = withoutTimeout(tokens)
  const swiz = swizArguments(basename(executable), args)
  if (swiz?.[0] === "issue") return swiz[1] === "close" || swiz[1] === "resolve"

  const gh = ghArguments(tokens)
  if (!gh) return false
  const [command, action] = commandWords(gh)
  if (command === "issue") return action === "close"
  if (command !== "api") return false
  return gh.some((arg) => /^(?:-[fF]=?|--(?:raw-)?field=)?state=closed$/.test(arg))
}

/** `D=path/github-delivery.sh; sh "$D" gh ...`: variables the same command set beforehand. */
function shellVariables(invocations: ShellInvocation[]): Map<string, string> {
  return new Map(
    invocations.flatMap(({ args, env }) => {
      if (!args.length) return [...env]
      if (args[0] !== "export") return []
      return args.slice(1).flatMap((arg): Array<[string, string]> => {
        const at = arg.indexOf("=")
        return at > 0 ? [[arg.slice(0, at), arg.slice(at + 1)]] : []
      })
    })
  )
}

function expandVariables(args: string[], variables: Map<string, string>): string[] {
  const expanded = args.map((arg) =>
    arg.replace(
      /\$(?:(\w+)|\{(\w+)\})/g,
      (raw, bare, braced) => variables.get(bare ?? braced) ?? raw
    )
  )
  // `GH="swiz gh"; $GH issue create` holds more than one word.
  if (!args[0]?.startsWith("$")) return expanded
  return [...tokenizeShellSegment(expanded[0]!), ...expanded.slice(1)]
}

/** Detect closures independently of the stricter check for a literal, standalone command. */
export function invokesIssueClose(command: string): boolean {
  const invocations = shellInvocations(command)
  const variables = shellVariables(invocations)
  return invocations.some(({ args }) => closesIssue(expandVariables(args, variables)))
}

interface GithubCliCommand {
  args: string[]
  words: string[]
  repository?: string
}

/** Resolve wrappers and repository options once for both issue targeting and filing evidence. */
export function githubCliCommands(command: string): GithubCliCommand[] {
  try {
    const invocations = shellInvocations(command)
    const variables = shellVariables(invocations)
    return invocations.flatMap(({ args, env }) => {
      const gh = ghArguments(expandVariables(args, variables))
      if (!gh) return []
      const repo = flagValue(gh, REPOSITORY_FLAGS) ?? env.get("GH_REPO") ?? variables.get("GH_REPO")
      return [{ args: gh, words: commandWords(gh), repository: repositorySlug(repo) }]
    })
  } catch {
    // An unparseable command proves nothing.
    return []
  }
}

/** Every issue the command would file. Quoted examples, comments and heredoc text do not count. */
export function issueFilings(command: string): IssueFiling[] {
  return githubCliCommands(command).flatMap((invocation) => ghFiling(invocation) ?? [])
}
