/** Pure command recognition shared by the thin dispatch client and the identity hook. */
import { basename, resolve } from "node:path"
import { accountArgument, isLocalGhCommand } from "./gh-local.ts"
import type { GitTransport } from "./github-git-transport.ts"
import type { IdentityOptions } from "./github-identity.ts"
import type { JsonLike } from "./schemas.ts"
import { isShellTool } from "./tool-matchers.ts"
import { shellInvocations } from "./utils/dependency-commands.ts"
import {
  deliveryGithubArgs,
  gitDeliveryCommand,
  isGitTransportCommand,
} from "./utils/git-delivery-command.ts"

export interface GithubInvocation {
  kind: "commit" | "github" | "config"
  args: string[]
  options: IdentityOptions
  repositoryOnly?: boolean
  preserveAuthor?: boolean
  directGh?: boolean
  explicitSigning?: boolean
  transport?: GitTransport
  pushWait?: string[]
}

const IDENTITY_CONFIG =
  /^(?:user\.(?:name|email|signingkey)|committer\.(?:name|email)|commit\.gpgsign|gpg\.(?:format|program|openpgp\.program))$/i

function gitArguments(args: string[]): { globals: string[]; subcommand?: string; rest: string[] } {
  const globals: string[] = []
  let index = 1
  while (args[index]?.startsWith("-")) {
    const arg = args[index++]!
    globals.push(arg)
    if (["-C", "-c", "--git-dir", "--work-tree", "--config-env"].includes(arg)) {
      const value = args[index++]
      if (value === undefined || /[$`]/.test(value))
        throw new Error(
          "Use a literal Git directory/config override so Swiz can verify the command's actual identity."
        )
      globals.push(value)
    }
  }
  return { globals, subcommand: args[index++], rest: args.slice(index) }
}

function preservesAuthor(rest: string[]): boolean {
  return (
    !rest.includes("--reset-author") &&
    rest.some(
      (arg) =>
        ["--amend", "--author", "--reuse-message", "--reedit-message", "-C", "-c"].includes(arg) ||
        /^--(?:author|reuse-message|reedit-message)=/.test(arg)
    )
  )
}

const COMMIT_VALUE_OPTIONS = new Set([
  "-m",
  "--message",
  "-F",
  "--file",
  "-C",
  "--reuse-message",
  "-c",
  "--reedit-message",
  "--author",
  "--date",
  "--cleanup",
  "--fixup",
  "--squash",
  "--trailer",
  "--pathspec-from-file",
])

function commitFlags(args: string[]): string[] {
  const flags: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--") break
    if (COMMIT_VALUE_OPTIONS.has(arg)) index++
    else if (arg.startsWith("-")) flags.push(arg)
  }
  return flags
}

function isHelpFlag(arg: string | undefined): boolean {
  return arg === "--help" || arg === "-h"
}

function commitInvocation(rest: string[], options: IdentityOptions): GithubInvocation | null {
  const flags = commitFlags(rest)
  if (flags.some((arg) => arg === "--dry-run" || isHelpFlag(arg))) return null
  if (flags.includes("--no-gpg-sign"))
    throw new Error("Commit signing cannot be disabled; remove --no-gpg-sign.")
  const signing = flags.find(
    (arg) => arg.startsWith("--gpg-sign=") || (arg.startsWith("-S") && arg.length > 2)
  )
  if (signing)
    options.gitArgs!.push(
      "-c",
      `user.signingkey=${signing.startsWith("-S") ? signing.slice(2) : signing.slice(11)}`
    )
  return {
    kind: "commit",
    explicitSigning: !!signing || flags.includes("-S") || flags.includes("--gpg-sign"),
    args: [],
    options,
    repositoryOnly: true,
    preserveAuthor: preservesAuthor(rest),
  }
}

function isLocalUrlQuery(subcommand: string | undefined, args: string[]): boolean {
  if (subcommand !== "ls-remote" || args[0] !== "--get-url") return false
  if (args[1] === "--") return args.length <= 3
  return args.length === 1 || (args.length === 2 && /^[\w./@:][\w./@:-]*$/.test(args[1]!))
}

export function gitInvocation(args: string[], options: IdentityOptions): GithubInvocation | null {
  const { globals, subcommand, rest } = gitArguments(args)
  const scoped = { ...options, gitArgs: globals }
  if (subcommand === "config")
    return rest.some((arg) => IDENTITY_CONFIG.test(arg)) &&
      !rest.some((arg) => /^--(?:get|list|show)/.test(arg))
      ? { kind: "config", args: [], options: scoped, repositoryOnly: true }
      : null
  if (subcommand === "commit") return commitInvocation(rest, scoped)
  if (rest.length === 1 && isHelpFlag(rest[0])) return null
  if (isLocalUrlQuery(subcommand, rest)) return null
  return isGitTransportCommand(subcommand)
    ? {
        kind: "github",
        args: [],
        options: scoped,
        repositoryOnly: true,
        transport: { command: subcommand, args: rest },
      }
    : null
}

export function deliveryOptions(
  options: IdentityOptions,
  scope: { account?: string; cwd?: string }
): IdentityOptions {
  if (scope.cwd && /[$`]/.test(scope.cwd))
    throw new Error("Use a literal checkout directory for GitHub account verification.")
  return { ...options, account: scope.account, cwd: resolve(options.cwd, scope.cwd ?? ".") }
}

function deliveryInvocation(input: string[], options: IdentityOptions): GithubInvocation {
  const parsed = deliveryGithubArgs(input)
  const scoped = deliveryOptions(options, parsed)
  const [action, flag, remote] = parsed.args
  if (action !== "--preflight" || flag !== "--push-remote")
    return { kind: "github", args: parsed.args, options: scoped }
  if (!remote || remote.startsWith("-") || parsed.args.length !== 3)
    throw new Error("Use --preflight --push-remote REMOTE.")
  return {
    kind: "github",
    args: [],
    options: scoped,
    transport: { command: "push", args: [remote], preflight: true },
  }
}

function helperInvocation(args: string[], options: IdentityOptions): GithubInvocation | null {
  const delivery = gitDeliveryCommand(args)
  if (delivery) {
    const git = gitInvocation(["git", ...delivery.args], deliveryOptions(options, delivery))
    if (git?.transport) git.transport.offline = delivery.offline
    return git
  }
  const helper = args.findIndex((arg) => basename(arg) === "github-delivery.sh")
  if (helper < 0) return null
  if (args[helper + 1] === "gh") return deliveryInvocation(args.slice(helper + 2), options)
  if (args[helper + 1] === "commit" && args[helper + 2] === "commit")
    return { kind: "commit", args: [], options, repositoryOnly: true }
  return null
}

function swizInvocation(args: string[], options: IdentityOptions): GithubInvocation | null {
  if (args[0] === "gh") {
    const parsed = accountArgument(args.slice(1))
    const local = [
      "--identity",
      "--check-signing",
      "--verify-signature",
      "--enable-offline-signing",
    ]
    if (isLocalGhCommand(parsed.args) || local.includes(parsed.args[0] ?? "")) return null
    return { kind: "github", args: parsed.args, options: { ...options, account: parsed.account } }
  }
  if (args[0] === "push-wait" || args[0] === "push-ci") {
    // The CLI handles help only in the first argument position.
    if (isHelpFlag(args[1])) return null
    return { kind: "github", args: [], options, pushWait: args.slice(1) }
  }
  if (["issue", "ci-wait", "cross-repo-issue"].includes(args[0] ?? ""))
    return { kind: "github", args: [], options }
  return null
}

function shellInvocation(
  invocation: ReturnType<typeof shellInvocations>[number],
  options: IdentityOptions
): GithubInvocation | null {
  const [executable = "", ...args] = invocation.args
  const name = basename(executable)
  if (name === "git") return gitInvocation(invocation.args, options)
  if (name === "swiz") return swizInvocation(args, options)
  if (name === "gh" && args[0] !== "auth" && !isLocalGhCommand(args))
    return { kind: "github", args, options, directGh: true }
  return helperInvocation(invocation.args, options)
}

function assertLiteralIdentityEnvironment(invocation: GithubInvocation): void {
  for (const [key, value] of Object.entries(invocation.options.env ?? {})) {
    if (/^(?:GIT_|GH_|GITHUB_|GNUPGHOME$)/.test(key) && value && /[$`]/.test(value))
      throw new Error(`Use a literal ${key} value so the command's identity can be verified.`)
  }
}

// A command supplies its Git identity, but must not reconfigure the proxy or
// certificate verification of the hook that checks it.
const networkSetting =
  /^(?:(?:HTTP|HTTPS|ALL|NO)_PROXY|CODEX_NETWORK_PROXY.*|SSL_CERT_(?:FILE|DIR)|GIT_(?:PROXY_)?SSL_.*|NODE_(?:EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED|USE_SYSTEM_CA)|CURL_CA_BUNDLE)$/i

export function githubInvocations(
  command: string,
  cwd: string,
  baseEnv = process.env
): GithubInvocation[] {
  const invocations = shellInvocations(command)
  const result: GithubInvocation[] = []
  for (const invocation of invocations) {
    const env = { ...baseEnv }
    for (const [name, value] of invocation.env) {
      if (!networkSetting.test(name)) env[name] = value
    }
    const target = shellInvocation(invocation, { cwd, env })
    if (target) result.push(target)
  }
  if (result.length && invocations.some((invocation) => invocation.args[0] === "cd"))
    throw new Error(
      "Use the tool working directory or git -C for identity-checked commands; a preceding cd cannot be verified safely."
    )
  for (const invocation of result) assertLiteralIdentityEnvironment(invocation)
  if (result.filter((invocation) => invocation.kind === "commit").length > 1)
    throw new Error(
      "Run each commit in a separate tool call so its signing identity can be verified exactly."
    )
  return result
}

export interface ReceiptInput {
  session_id?: string
  tool_use_id?: string
  cwd?: string
  tool_input?: { command?: string }
}

type ResponseValue = JsonLike | undefined

function structuredCommitSha(response: Exclude<ResponseValue, undefined>): string | undefined {
  if (!response || typeof response !== "object" || Array.isArray(response)) return undefined
  return typeof response.sha === "string" && /^[a-f0-9]{40,64}$/.test(response.sha)
    ? response.sha
    : undefined
}

export function createdCommitSha(response: ResponseValue): string | undefined {
  if (response && typeof response === "object") {
    const structured = structuredCommitSha(response)
    if (structured) return structured
    for (const value of Object.values(response)) {
      const sha = createdCommitSha(value)
      if (sha) return sha
    }
    return undefined
  }
  const output = typeof response === "string" ? response : ""
  const normalized = output.replaceAll("\\n", "\n").replaceAll('\\"', '"')
  return (
    normalized.match(/^\[[^\]\n]*\s([a-f0-9]{7,64})\]\s/m)?.[1] ??
    normalized.match(/"sha"\s*:\s*"([a-f0-9]{40,64})"/)?.[1]
  )
}

export function identityHookTargets(input: ReceiptInput): GithubInvocation[] {
  return githubInvocations(input.tool_input?.command ?? "", input.cwd ?? process.cwd())
}

function postflightApplies(targets: GithubInvocation[], response: ResponseValue): boolean {
  const target = targets.find((item) => item.kind !== "github")
  return target?.kind === "config" || (target?.kind === "commit" && !!createdCommitSha(response))
}

type IdentityPayload = ReceiptInput & { tool_name?: string; tool_response?: ResponseValue }

/** Share the hook's command recognition with transport deadline selection. */
export function identityHookApplies(
  canonicalEvent: string,
  payload?: string | IdentityPayload
): boolean {
  if (!payload || !["preToolUse", "postToolUse"].includes(canonicalEvent)) return false
  try {
    const input: IdentityPayload = typeof payload === "string" ? JSON.parse(payload) : payload
    if (!isShellTool(input.tool_name ?? "")) return false
    const targets = identityHookTargets(input)
    if (canonicalEvent === "preToolUse") return targets.some((target) => target.kind !== "config")
    return postflightApplies(targets, input.tool_response)
  } catch {
    // Invalid/unsafe commands are rejected immediately by the hook itself.
    return false
  }
}
