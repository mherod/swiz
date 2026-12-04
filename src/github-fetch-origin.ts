import { createHash, randomUUID } from "node:crypto"
import {
  abortGhCall,
  assertGhCallAvailable,
  fetchTimeoutDigest,
  forgetFetchTimeout,
  GITHUB_IDENTITY_TIMEOUT_REASON,
  getGhCallWindowStats,
  rememberFetchTimeout,
} from "./gh-call-window.ts"
import type { FetchGuard } from "./github-fetch-process.ts"
import {
  effectiveCommitterEmail,
  githubCredentialHelper,
  githubRemoteHost,
  type IdentityOptions,
  identityCommandOutput,
  runIdentityCommand,
  savedFetchToken,
  verifyNamedFetchAccount,
} from "./github-identity.ts"
import { GithubIdentityTimeout } from "./github-identity-probe.ts"
import { isInstalledDeliveryScript } from "./utils/git-delivery-command.ts"
import { tokenizeShellSegment } from "./utils/shell-patterns.ts"

type FetchEntry = "native" | "launcher" | "credential"

/** Accept one literal read. A compound shell command or a lookalike launcher retains the regular gate. */
export function exactFetchEntry(
  command: string,
  home = process.env.HOME
): "native" | "launcher" | undefined {
  const source = command.trim()
  if (/^git[ \t]+fetch[ \t]+origin$/.test(source)) return "native"
  if (!home || !/^[\w./ '":\t-]+$/.test(source)) return undefined
  const tokens = tokenizeShellSegment(source)
  if (["sh", "bash"].includes(tokens[0]!)) tokens.shift()
  const launcher = tokens.shift() ?? ""
  if (tokens.join(" ") !== "git fetch origin" || tokens.length !== 3) return undefined
  return isInstalledDeliveryScript(launcher, home, "github-delivery.sh") ? "launcher" : undefined
}

function git(options: IdentityOptions, args: string[]) {
  return runIdentityCommand(["git", ...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    signal: options.signal,
  })
}

async function configValue(options: IdentityOptions, args: string[]): Promise<string> {
  const result = await git(options, args)
  if (result.exitCode === 1 && !result.stderr && !result.timedOut && !result.aborted) return ""
  return identityCommandOutput(result, "Read configured HTTPS fetch identity")
}

export async function configuredFetchOrigin(options: IdentityOptions): Promise<string | undefined> {
  const raw = await configValue(options, ["config", "--get-all", "remote.origin.url"])
  if (!/^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/?$/.test(raw)) return undefined
  if (raw !== (await configValue(options, ["remote", "get-url", "--all", "origin"])))
    return undefined
  const url = new URL(raw)
  if (url.href !== raw || !(await githubRemoteHost(raw, options))) return undefined
  return raw
}

const LOGIN = /^[a-z\d][a-z\d-]*$/i

function configuredLogin(
  pin: string,
  configured: string,
  email: string,
  host: string
): string | undefined {
  const noreply =
    host === "github.com" && /^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/i.exec(email)?.[1]
  const logins = [pin, noreply, configured]
    .filter((value): value is string => !!value)
    .map((value) => value.toLowerCase())
  if (logins.some((login) => !LOGIN.test(login)) || new Set(logins).size > 1)
    throw new Error(
      "The origin's credential username and the checkout's GitHub noreply identity must name the same valid account."
    )
  return pin || noreply ? logins[0] : undefined
}

async function matchesGitUrl(
  options: IdentityOptions,
  scope: string,
  origin: string,
  login: string
): Promise<boolean> {
  const family = scope.split(".")[0]!
  if (scope === family) return true
  // Git's URL matcher handles path precedence, wildcards and optional usernames. The
  // temporary key lets Git match this individual section without discarding repeated values.
  const marker = `swiz-match-${randomUUID()}`
  const named = new URL(origin)
  named.username = login
  const matches = await Promise.all(
    [origin, named.href].map((url) =>
      configValue(options, [
        "-c",
        `${scope}.${marker}=yes`,
        "config",
        "--get-urlmatch",
        `${family}.${marker}`,
        url,
      ])
    )
  )
  return matches.includes("yes")
}

async function fetchTransportConfig(options: IdentityOptions, origin: string, login: string) {
  const result = await git(options, [
    "config",
    "--null",
    "--get-regexp",
    "^(credential(\\..+)?\\.helper|http(\\..+)?\\.extraheader)$",
  ])
  if (result.exitCode !== 1 || result.stderr)
    identityCommandOutput(result, "Inspect Git transport configuration")
  const entries = result.stdout
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const separator = record.indexOf("\n")
      if (separator < 0) throw new Error("Git returned an ambiguous transport configuration entry.")
      const key = record.slice(0, separator)
      return { scope: key.slice(0, key.lastIndexOf(".")), value: record.slice(separator + 1) }
    })
  const scopes = [...new Set(entries.map((entry) => entry.scope))]
  const applicable = new Map(
    await Promise.all(
      scopes.map(
        async (scope) => [scope, await matchesGitUrl(options, scope, origin, login)] as const
      )
    )
  )
  const helpers: string[] = [],
    headers: string[] = []
  for (const entry of entries) {
    if (!applicable.get(entry.scope)) continue
    const values = entry.scope.startsWith("credential") ? helpers : headers
    if (entry.value) values.push(entry.value)
    else values.length = 0
  }
  return { helpers, headers }
}

async function fetchBinding(options: IdentityOptions, origin: string, entry: FetchEntry) {
  const host = new URL(origin).hostname
  const [email, pin, configured, directory] = await Promise.all([
    effectiveCommitterEmail(options),
    // A generic credential.username must not act as an account pin for every host.
    configValue(options, [
      "-c",
      "credential.username=",
      "config",
      "--get-urlmatch",
      "credential.username",
      origin,
    ]),
    configValue(options, ["config", "--get-urlmatch", "credential.username", origin]),
    configValue(options, ["rev-parse", "--absolute-git-dir"]),
  ])
  const login = configuredLogin(pin, configured, email, host)
  if (!login) return undefined
  const { helpers, headers } = await fetchTransportConfig(options, origin, login)
  if (headers.some((header) => /^\s*(?:proxy-)?authorization\s*:/im.test(header)))
    throw new Error("An HTTP authorization header overrides the configured Git fetch credential.")
  // A native fetch must go through our account-checking helper. The installed launcher
  // checks the username and digest returned by its configured helper before supplying them to Git.
  if (entry !== "launcher" && (helpers.length !== 1 || helpers[0] !== githubCredentialHelper()))
    return undefined
  const binding = createHash("sha256")
    .update(JSON.stringify([directory, origin, email, login]))
    .digest("hex")
  return { login, host, email, binding }
}

interface CredentialRequest {
  host?: string
  username?: string
  path?: string
}

function checkCredentialRequest(fields: CredentialRequest, origin: string, login: string): void {
  const url = new URL(origin)
  if (
    fields.host !== url.hostname ||
    (fields.username !== undefined && fields.username.toLowerCase() !== login) ||
    (fields.path !== undefined && fields.path !== url.pathname.slice(1))
  )
    throw new Error(
      "Git requested a different host, path or username from the configured HTTPS fetch."
    )
}

function requireFetchBudget(): void {
  const { used, limit, incident } = getGhCallWindowStats()
  if (
    used === null ||
    used >= limit ||
    (incident && incident.reason !== GITHUB_IDENTITY_TIMEOUT_REASON)
  )
    abortGhCall()
}

function existingFetchTimeout(
  entry: FetchEntry,
  binding: string,
  login: string,
  guard?: FetchGuard
): string | undefined {
  if (guard && guard.login !== login)
    throw new Error("The Git delivery launcher requested a different account for this fetch.")
  const receipt = fetchTimeoutDigest(binding)
  const nativeRetry =
    entry === "native" && getGhCallWindowStats().incident?.reason === GITHUB_IDENTITY_TIMEOUT_REASON
  if (receipt && (entry === "credential" || nativeRetry)) {
    requireFetchBudget()
    return receipt
  }
  assertGhCallAvailable()
  forgetFetchTimeout(binding)
  return undefined
}

interface FetchAccount {
  login: string
  token: string
  timedOut: boolean
}

function credentialDigest(token: string): string {
  if (!/^\S+$/.test(token) || token.includes("\0"))
    throw new Error("The named GitHub credential cannot be used by Git.")
  return createHash("sha256").update(token).digest("hex")
}

export async function configuredOriginAccount(
  options: IdentityOptions,
  origin: string,
  entry: FetchEntry,
  fields?: CredentialRequest,
  guard?: FetchGuard
): Promise<FetchAccount | undefined> {
  const identity = await fetchBinding(options, origin, entry)
  if (!identity) return undefined
  const { login, host, email, binding } = identity
  if (fields) checkCredentialRequest(fields, origin, login)
  const receipt = existingFetchTimeout(entry, binding, login, guard)
  const token = await savedFetchToken(host, login, options, receipt ? binding : undefined)
  const digest = credentialDigest(token)
  if ([receipt, guard?.digest].some((expected) => expected !== undefined && expected !== digest)) {
    forgetFetchTimeout(binding)
    throw new Error(
      "The saved GitHub credential changed after the fetch check. Retry live account verification."
    )
  }
  if (receipt) return { login, token, timedOut: true }
  try {
    await verifyNamedFetchAccount({ host, email, login, token }, options)
    return { login, token, timedOut: false }
  } catch (error) {
    if (!(error instanceof GithubIdentityTimeout) || !error.remote) throw error
    rememberFetchTimeout(binding, digest)
    return { login, token, timedOut: true }
  }
}

export async function checkConfiguredFetch(
  command: string,
  options: IdentityOptions
): Promise<string | undefined> {
  const entry = exactFetchEntry(command)
  if (!entry) return undefined
  const origin = await configuredFetchOrigin(options)
  if (!origin) return undefined
  const account = await configuredOriginAccount(options, origin, entry)
  if (!account) return undefined
  return account.timedOut
    ? `GitHub's account check timed out. Git may authenticate this fetch of origin with the configured credential for ${account.login}.`
    : ""
}
