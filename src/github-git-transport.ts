import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import { parseRemoteUrl } from "./git/remote-url.ts"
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
  preflight?: boolean
  rejectUnknownRemote?: boolean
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
  "--no-ff",
  "--rebase",
  "--no-rebase",
  "--delete",
  "--follow-tags",
  "--mirror",
  "--no-recurse-submodules",
  "--no-write-fetch-head",
  "--force",
  "-f",
  "--force-with-lease",
])

function transportFlag(command: GitTransportCommand, arg: string): boolean {
  if (SIMPLE_FLAGS.has(arg) || arg.startsWith("--force-with-lease=")) return true
  if (command !== "pull") return false
  // Pull's signing key is optional and attached. It never consumes the remote operand.
  return (
    /^(?:-S\S*|--gpg-sign(?:=\S+)?)$/.test(arg) ||
    /^--(?:no-)?autostash$/.test(arg) ||
    /^--rebase=(?:false|true|merges|interactive)$/.test(arg)
  )
}

function remoteOperand({ args, command }: GitTransport): string | undefined {
  let operand: string | undefined
  let options = true
  for (const arg of args) {
    if (arg === "--" && options) options = false
    else if (options && arg.startsWith("-")) {
      if (!transportFlag(command, arg)) return undefined
    } else operand ??= arg
  }
  return operand ?? ""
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

export async function defaultRemote(
  request: GitTransport,
  options: IdentityOptions
): Promise<string> {
  const branch = await transportGit(options, ["symbolic-ref", "--quiet", "--short", "HEAD"])
  const name = branch.exitCode === 0 ? branch.stdout.trim() : undefined
  const keys: string[] = []
  if (request.command === "push") {
    if (name) keys.push(`branch.${name}.pushRemote`)
    keys.push("remote.pushDefault")
  }
  if (name) keys.push(`branch.${name}.remote`)
  for (const key of keys) {
    const result = await transportGit(options, ["config", "--get", key])
    if (result.exitCode !== 1) return identityCommandOutput(result, "Resolve Git remote")
  }
  const remotes = identityCommandOutput(await transportGit(options, ["remote"]), "List Git remotes")
  return remotes && !remotes.includes("\n") ? remotes : "origin"
}

async function directTransportUrls(
  remote: string,
  request: GitTransport,
  options: IdentityOptions
) {
  const pushUrl = request.command === "push" && (await explicitPushUrl(remote, options))
  if (pushUrl) return [pushUrl]
  const result = await transportGit(options, ["ls-remote", "--get-url", "--", remote])
  const url = identityCommandOutput(result, "Resolve Git transport")
  // Git echoes an unconfigured name unchanged. It can still be a local directory.
  if (request.rejectUnknownRemote && url === remote && !url.includes(":")) {
    const local = await stat(resolve(options.cwd, url)).catch(() => null)
    if (!local?.isDirectory()) return []
  }
  return url ? [url] : []
}

async function transportUrls(request: GitTransport, options: IdentityOptions): Promise<string[]> {
  const operand = remoteOperand(request)
  if (operand === undefined || /[\s$`]/.test(operand)) return []
  const remote = operand || (await defaultRemote(request, options))
  const push = request.command === "push"
  const flags = push ? ["--push", "--all"] : []
  const result = await transportGit(options, ["remote", "get-url", ...flags, "--", remote])
  if (result.exitCode !== 0 && !result.aborted && !result.timedOut)
    return directTransportUrls(remote, request, options)
  return identityCommandOutput(result, "Resolve Git transport").split("\n").filter(Boolean)
}

async function sshDestination(url: string, options: IdentityOptions): Promise<boolean> {
  if (!/^(?:ssh:\/\/|(?:[^/:\s]+@)?[^/:\s]+:[^/])/.test(url)) return false
  const remote = parseRemoteUrl(url)
  if (!remote || !(await githubRemoteHost(url, options))) return false
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(remote.slug))
    throw new Error("Cannot verify the repository owner of the SSH destination.")
  return true
}

/** SSH authenticates at Git's destination. HTTPS keeps its verified credential helper. */
export async function usesGithubSsh(
  request: GitTransport,
  options: IdentityOptions
): Promise<boolean> {
  const urls = await transportUrls(request, options)
  return await checkSsh(request, options, urls)
}

async function checkSsh(request: GitTransport, options: IdentityOptions, urls: string[]) {
  const ssh = await Promise.all(urls.map((url) => sshDestination(url, options)))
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

/** Verify each effective HTTPS destination separately, including pushurl and insteadOf. */
export async function githubTransportTargets(
  request: GitTransport,
  options: IdentityOptions
): Promise<{ ssh: boolean; urls: string[] }> {
  const urls = await transportUrls(request, options)
  const ssh = await checkSsh(request, options, urls)
  if (request.preflight) {
    const [url, other] = [...new Set(urls)]
    if (!url || other || !(await githubRemoteHost(url, options)))
      throw new Error("Specify one GitHub push destination for the preflight.")
    return { ssh, urls: [url] }
  }
  if (ssh) return { ssh, urls: [] }
  if (!urls.length)
    throw new Error("Cannot verify the Git destination. Specify a single configured remote.")
  const https = new Set<string>()
  for (const url of urls) {
    if (url.startsWith("https://") && (await githubRemoteHost(url, options))) https.add(url)
  }
  return { ssh: false, urls: [...https] }
}
