import { GhCallLimitReached, reserveGhCall } from "./gh-call-window.ts"
import { configuredFetchOrigin } from "./github-fetch-origin.ts"
import {
  cleanGithubEnvironment,
  effectiveCommitterEmail,
  githubIdentities,
  githubRemoteHost,
  type IdentityOptions,
  identityCommandOutput,
  runIdentityCommand,
  savedFetchToken,
  verifyNamedFetchAccount,
} from "./github-identity.ts"
import { spawnWithTimeout } from "./utils/process-utils.ts"

const loginPattern = /^[a-z0-9][a-z0-9-]*$/i

export async function credentialHost(
  fields: Record<string, string>,
  options: IdentityOptions
): Promise<string | undefined> {
  const host = fields.host?.toLowerCase()
  if (
    !host ||
    !/^[a-z0-9][a-z0-9.-]*$/.test(host) ||
    host.includes("..") ||
    fields.protocol !== "https" ||
    /[\r\n\0]/.test(fields.path ?? "")
  )
    return undefined
  return githubRemoteHost(`https://${host}/`, options)
}

function gitReply(login: string, token: string): string {
  if (!loginPattern.test(login) || !token || /[\s\0]/.test(token)) return ""
  return `username=${login}\npassword=${token}\n\n`
}

async function usernameForUrl(url: string, options: IdentityOptions): Promise<string> {
  const result = await runIdentityCommand(
    ["git", "config", "--get-urlmatch", "credential.username", url],
    { cwd: options.cwd, env: options.env ?? process.env, signal: options.signal }
  )
  if (result.exitCode === 1 && !result.stderr && !result.aborted && !result.timedOut) return ""
  return identityCommandOutput(result, "Read configured Git credential username")
}

async function configuredUsername(
  fields: Record<string, string>,
  host: string,
  options: IdentityOptions
) {
  if (fields.path) return usernameForUrl(`https://${host}/${fields.path}`, options)
  const origin = await configuredFetchOrigin(options)
  const url = origin && new URL(origin).host === host ? origin : `https://${host}/`
  const configured = await usernameForUrl(url, options)
  const requested = fields.username?.toLowerCase()
  if (!requested || !configured || configured.toLowerCase() === requested) return configured
  // Git usually drops the path after it has applied credential.<url>.username. A second
  // remote on the same host may select a different account from origin.
  for (const remote of await httpsRemotes(host, options)) {
    if ((await usernameForUrl(remote, options)).toLowerCase() === requested) return requested
  }
  return configured
}

async function httpsRemotes(host: string, options: IdentityOptions) {
  const result = await runIdentityCommand(["git", "remote", "-v"], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    signal: options.signal,
  })
  return new Set(
    identityCommandOutput(result, "Read Git remotes")
      .split("\n")
      .map((line) => line.split(/\s+/)[1])
      .filter((remote): remote is string => remote?.startsWith(`https://${host}/`) === true)
  )
}

async function configuredLogin(
  fields: Record<string, string>,
  host: string,
  options: IdentityOptions
): Promise<string | undefined> {
  const configured = await configuredUsername(fields, host, options)
  const email = await effectiveCommitterEmail(options).catch(() => {
    options.signal?.throwIfAborted()
    return ""
  })
  const noreply =
    host === "github.com" && /^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/i.exec(email)?.[1]
  const names = [fields.username, configured, noreply]
    .filter((name): name is string => !!name)
    .map((name) => name.toLowerCase())
  if (new Set(names).size > 1 || names.some((name) => !loginPattern.test(name)))
    throw new Error("Git's requested username conflicts with the configured repository account.")
  return names[0]
}

/** Check the account Git selected before considering any unrelated saved account. */
export async function verifiedRequestedCredential(
  fields: Record<string, string>,
  host: string,
  options: IdentityOptions
): Promise<string> {
  const login = await configuredLogin(fields, host, options)
  if (!login) return verifiedEmailCredential(host, login, options)
  let token: string
  try {
    token = await savedFetchToken(host, login, options)
  } catch (error) {
    if (error instanceof GhCallLimitReached) throw error
    options.signal?.throwIfAborted()
    return verifiedEmailCredential(host, login, options)
  }
  const email = await effectiveCommitterEmail(options)
  await verifyNamedFetchAccount({ host, login, token, email }, options)
  return gitReply(login, token)
}

async function verifiedEmailCredential(
  host: string,
  login: string | undefined,
  options: IdentityOptions
) {
  const account = await githubIdentities.resolve(["--hostname", host], options)
  if (login && login.toLowerCase() !== account.login.toLowerCase()) return "quit=true\n\n"
  const env = account.environment()
  return gitReply(account.login, env.GH_TOKEN ?? env.GH_ENTERPRISE_TOKEN ?? "")
}

/** Only reached when hosted verification is unavailable. Git still authenticates to the original host. */
export async function configuredCredentialDuringIncident(
  fields: Record<string, string>,
  cwd: string
): Promise<string> {
  const env = cleanGithubEnvironment(process.env)
  const options = { cwd, env, signal: AbortSignal.timeout(3_000) }
  const host = await credentialHost(fields, options)
  if (!host) return ""
  const login = await configuredLogin(fields, host, options)
  if (login) {
    try {
      return gitReply(login, await savedFetchToken(host, login, options))
    } catch (error) {
      if (!(error instanceof GhCallLimitReached)) return ""
      // The online fetch lookup can require its short-lived receipt for keychain access.
      // The named auth-token lookup below is local and still consumes a CLI call slot.
    }
  }

  return localCliCredential(host, login, options)
}

async function localCliCredential(
  host: string,
  login: string | undefined,
  options: IdentityOptions
) {
  const gh = Bun.which("gh", { cwd: options.cwd, PATH: options.env?.PATH })
  if (!gh || !reserveLocalCliCall()) return ""
  const args = login
    ? [gh, "auth", "token", "--hostname", host, "--user", login]
    : [gh, "auth", "git-credential", "get"]
  const result = await spawnWithTimeout(args, {
    cwd: options.cwd,
    env: options.env,
    signal: options.signal,
    timeoutMs: 2_000,
    stdin: login ? undefined : `protocol=https\nhost=${host}\n\n`,
  })
  if (result.exitCode !== 0 || result.timedOut || result.aborted) return ""
  return login ? gitReply(login, result.stdout.trim()) : parseLoginReply(result.stdout)
}

function parseLoginReply(output: string): string {
  const username = /^username=([^\r\n]+)$/m.exec(output)?.[1] ?? ""
  const token = /^password=([^\r\n]+)$/m.exec(output)?.[1] ?? ""
  return gitReply(username, token)
}

function reserveLocalCliCall(): boolean {
  try {
    reserveGhCall({ allowDuringIncident: true })
    return true
  } catch (error) {
    if (error instanceof GhCallLimitReached) return false
    throw error
  }
}
