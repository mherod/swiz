import { parseRemoteUrl } from "./git-helpers.ts"
import {
  githubRemoteHost,
  type IdentityOptions,
  identityCommandOutput,
  runIdentityCommand,
} from "./github-identity.ts"
import type { GitTransportCommand } from "./utils/git-delivery-command.ts"

export interface GitTransport {
  command: GitTransportCommand
  args: string[]
  offline?: boolean
}

// Only select SSH for unambiguous single-destination operations. Git can change or
// multiply the destination with options such as --repo, --multiple and --all.
const SIMPLE_FLAGS = new Set([
  "-v",
  "--verbose",
  "-q",
  "--quiet",
  "-n",
  "--dry-run",
  "-u",
  "--set-upstream",
  "--porcelain",
  "--atomic",
  "--progress",
  "--prune",
  "--prune-tags",
  "--no-tags",
  "--tags",
  "--heads",
  "--branches",
  "--refs",
  "--exit-code",
  "--ff-only",
  "--no-recurse-submodules",
  "--no-write-fetch-head",
  "--force",
  "-f",
  "--force-with-lease",
])

function remoteOperand(args: string[]): string | undefined {
  let operand: string | undefined
  let options = true
  for (const arg of args) {
    if (arg === "--" && options) options = false
    else if (options && arg.startsWith("-")) {
      if (!SIMPLE_FLAGS.has(arg)) return undefined
    } else operand ??= arg
  }
  return operand
}

function transportGit(options: IdentityOptions, args: string[]) {
  return runIdentityCommand(["git", ...(options.gitArgs ?? []), ...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    signal: options.signal,
  })
}

async function explicitPushUrl(url: string, options: IdentityOptions): Promise<string | undefined> {
  const result = await transportGit(options, [
    "config",
    "--null",
    "--get-regexp",
    "^url\\..*\\.pushinsteadof$",
  ])
  if (result.exitCode === 1 && !result.stderr) return undefined
  identityCommandOutput(result, "Read Git push URL rewrites")
  // Git chooses the longest matching pushInsteadOf prefix on the original URL.
  let longest = -1
  let rewritten: string | undefined
  for (const rule of result.stdout.split("\0")) {
    const separator = rule.indexOf("\n")
    const prefix = rule.slice(separator + 1)
    if (separator < 0 || prefix.length <= longest || !url.startsWith(prefix)) continue
    longest = prefix.length
    rewritten = rule.slice(4, separator - ".pushinsteadof".length) + url.slice(prefix.length)
  }
  return rewritten
}

async function transportUrls(request: GitTransport, options: IdentityOptions): Promise<string[]> {
  const remote = remoteOperand(request.args)
  if (!remote || /[\s$`]/.test(remote)) return []
  const git = (args: string[]) => transportGit(options, args)
  const flags = request.command === "push" ? ["--push", "--all"] : []
  let result = await git(["remote", "get-url", ...flags, "--", remote])
  if (result.exitCode !== 0 && parseRemoteUrl(remote)) {
    const pushUrl = request.command === "push" && (await explicitPushUrl(remote, options))
    if (pushUrl) return [pushUrl]
    result = await git(["ls-remote", "--get-url", "--", remote])
  }
  if (result.exitCode !== 0) return []
  return identityCommandOutput(result, "Resolve Git transport").split("\n").filter(Boolean)
}

async function sshDestination(
  url: string,
  push: boolean,
  options: IdentityOptions
): Promise<boolean> {
  if (!/^(?:ssh:\/\/|(?:[^/:\s]+@)?[^/:\s]+:[^/])/.test(url)) return false
  const remote = parseRemoteUrl(url)
  if (!remote || !(await githubRemoteHost(url, options))) return false
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(remote.slug))
    throw new Error("Cannot verify the repository owner of the SSH destination.")
  if (push && remote.slug.split("/")[0]?.toLowerCase() === "openai")
    throw new Error(
      "Pushes to OpenAI repositories require HTTPS and live GitHub account verification."
    )
  return true
}

/** SSH authenticates at Git's destination. HTTPS keeps its verified credential helper. */
export async function usesGithubSsh(
  request: GitTransport,
  options: IdentityOptions
): Promise<boolean> {
  const urls = await transportUrls(request, options)
  const ssh = await Promise.all(
    urls.map((url) => sshDestination(url, request.command === "push", options))
  )
  if (ssh.length && ssh.every(Boolean)) return true
  if (request.offline) {
    if (urls.some((url) => url.startsWith("https://"))) {
      if (
        request.command === "fetch" &&
        request.args.length === 1 &&
        request.args[0] === "origin"
      ) {
        throw new Error(
          "Retry git fetch origin over the configured HTTPS remote without --offline. The normal fetch can use its named credential if the GitHub API times out."
        )
      }
      throw new Error(
        `The effective destination uses HTTPS and requires live GitHub account verification. Keep the configured HTTPS remote and retry the ${request.command} without --offline when verification is available.`
      )
    }
    throw new Error(
      `Offline Git ${request.command} requires an approved SSH destination. Swiz could not establish a single SSH transport for this operation. Specify the configured SSH remote explicitly.`
    )
  }
  return false
}
