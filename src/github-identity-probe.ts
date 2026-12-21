import {
  abortGhCall,
  GITHUB_IDENTITY_TIMEOUT_REASON,
  recordGhIncident,
  reserveGhCall,
} from "./gh-call-window.ts"
import { acquireGhSlot } from "./gh-rate-limit.ts"
import { isGhRequestTimeout, isGithubTransientFailure, observeGhResult } from "./gh-response.ts"
import {
  GithubConnectionError,
  type GithubCredentials,
  nextGithubPage,
  requestGithub,
} from "./github-http.ts"
import { timeIdentityCommand } from "./github-identity-timing.ts"
import { noteGithubIncident } from "./github-incident.ts"
import type { JsonLike } from "./schemas.ts"
import { type SpawnWithTimeoutResult, spawnWithTimeout } from "./utils/process-utils.ts"

export type IdentityEnvironment = Record<string, string | undefined>
export type IdentityRunner = (
  args: string[],
  options: { cwd: string; env: IdentityEnvironment; signal?: AbortSignal; stdin?: string }
) => Promise<SpawnWithTimeoutResult>

export function githubTokenName(host: string): string {
  return host === "github.com" || host.endsWith(".ghe.com") ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN"
}

// GitHub and intermediaries can echo credentials or arbitrary text in a response.
// Only copy known public messages into hook output. Keep the HTTP status in all cases.
const publicIdentityMessages = new Set([
  "Bad credentials",
  "Requires authentication",
  "Forbidden",
  "Not Found",
  "Resource not accessible by integration",
  "Resource not accessible by personal access token",
  "Validation Failed",
])

export function identityRequestFailure(
  path: "/user" | "/user/emails" | "/users/{username}/gpg_keys",
  result: SpawnWithTimeoutResult
): string {
  const firstLine = result.stderr.split(/[\r\n]/, 1)[0] ?? ""
  const api = /^HTTP ([1-5]\d{2})(?:: (.*))?$/i.exec(firstLine)
  const cli = /^gh: (.*) \(HTTP ([1-5]\d{2})\)$/i.exec(firstLine)
  const [status, message] = api ? [api[1], api[2]] : [cli?.[2], cli?.[1]]
  if (!status) return `GET ${path} failed.`
  const detail = publicIdentityMessages.has(message ?? "") ? ` (${message})` : ""
  return `GET ${path} returned HTTP ${status}${detail}.`
}

async function fetchIdentity(
  args: string[],
  options: Parameters<IdentityRunner>[1],
  onTimeout: () => never,
  onStart?: () => void,
  timeoutMs = 8_000
): Promise<SpawnWithTimeoutResult> {
  const host = args[3]!
  const credentials: GithubCredentials = { host, token: options.env[githubTokenName(host)] ?? "" }
  let endpoint: string | undefined = args[4]!
  const pages: JsonLike[] = []
  const seen = new Set<string>()
  while (endpoint) {
    if (seen.has(endpoint)) throw new Error("GitHub returned a repeated identity page.")
    seen.add(endpoint)
    const reply = await requestGithub(credentials, endpoint, {
      signal: options.signal,
      timeoutMs,
      onTimeout,
      onStart,
    })
    if (reply.response.status >= 500)
      throw new GithubConnectionError(`GitHub returned HTTP ${reply.response.status}.`)
    const stdout = new TextDecoder().decode(reply.bytes)
    if (reply.error) return { stdout: "", stderr: reply.error, exitCode: 1, timedOut: false }
    if (!args.includes("--paginate")) return { stdout, stderr: "", exitCode: 0, timedOut: false }
    pages.push(JSON.parse(stdout))
    endpoint = nextGithubPage(reply)
  }
  return { stdout: JSON.stringify(pages), stderr: "", exitCode: 0, timedOut: false }
}

const spawnIdentityCommand: IdentityRunner = (args, options) => {
  if (args[0] === "gh" && !options.signal?.aborted)
    reserveGhCall({ allowDuringIncident: args[1] === "auth" && args[2] === "token" })
  return timeIdentityCommand(args, (onSpawn) =>
    spawnWithTimeout(args, { ...options, timeoutMs: 8_000, sigkillGraceMs: 100, onSpawn })
  )
}

export class GithubIdentityTimeout extends Error {
  override name = "GithubIdentityTimeout"
  readonly isGithubIncident: boolean
  constructor(readonly remote: boolean) {
    const step = remote ? "the GitHub API request" : "the local identity check"
    super(
      `GitHub identity verification is unavailable because ${step} timed out. Retry the check later.`
    )
    this.isGithubIncident = remote
  }
}

export function checkIdentitySignal(signal?: AbortSignal): void {
  if (signal?.aborted && signal.reason?.name === "TimeoutError")
    throw new GithubIdentityTimeout(false)
  signal?.throwIfAborted()
}

function probeTimedOut(
  result: SpawnWithTimeoutResult,
  remote: boolean,
  signal?: AbortSignal
): boolean {
  if (result.aborted && signal?.reason?.name !== "TimeoutError") {
    signal?.throwIfAborted()
    throw new Error("GitHub identity verification was cancelled.")
  }
  return result.timedOut || !!result.aborted || (remote && isGhRequestTimeout(result))
}

function observeIdentityResult(result: SpawnWithTimeoutResult, remote: boolean): void {
  observeGhResult(result)
  if (remote && isGithubTransientFailure(result)) {
    throw new GithubConnectionError(
      result.stderr.trim() || "GitHub API request failed transiently."
    )
  }
}

/** All parallel credential candidates in one identity check share one timeout observation. */
export function createGithubIdentityProbe(
  runner: IdentityRunner = runIdentityCommand,
  verifyCli = false,
  fetchRead?: { timeoutMs: number; onRemoteTimeout: () => never }
): IdentityRunner {
  // Wrap the underlying command once, including when a caller supplies the default runner explicitly.
  const run = runner === runIdentityCommand ? spawnIdentityCommand : runner
  let cooldown: boolean | undefined
  const onRemoteTimeout = (): never => {
    cooldown ??= recordGhIncident(GITHUB_IDENTITY_TIMEOUT_REASON, false)
    if (fetchRead) return fetchRead.onRemoteTimeout()
    if (cooldown) abortGhCall()
    const error = new GithubIdentityTimeout(true)
    noteGithubIncident(error)
    throw error
  }
  return async (args, options) => {
    const gh = args[0] === "gh"
    const remote = gh && args[1] === "api"
    checkIdentitySignal(options.signal)
    if (remote && runner === runIdentityCommand && !verifyCli)
      return timeIdentityCommand(
        args,
        (onStart) => fetchIdentity(args, options, onRemoteTimeout, onStart, fetchRead?.timeoutMs),
        "request"
      )
    if (remote) {
      await acquireGhSlot({ skipBootstrap: true, signal: options.signal })
      checkIdentitySignal(options.signal)
    }
    const result = await run(args, options)
    if (probeTimedOut(result, remote, options.signal)) {
      if (remote) return onRemoteTimeout()
      throw new GithubIdentityTimeout(false)
    }
    if (gh) observeIdentityResult(result, remote)
    return result
  }
}

/** A standalone gh verification gets its own observation. Local signing commands keep their result. */
export const runIdentityCommand: IdentityRunner = (args, options) =>
  args[0] === "gh"
    ? createGithubIdentityProbe(undefined, true)(args, options)
    : spawnIdentityCommand(args, options)
