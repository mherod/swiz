import { assertGhCallAvailable, GhCallLimitReached, reserveGhCall } from "./gh-call-window.ts"
import { configuredFetchOrigin } from "./github-fetch-origin.ts"
import {
  cleanGithubEnvironment,
  GithubRepositoryAccessError,
  githubIdentities,
  githubRemoteHost,
  type IdentityOptions,
  identityCommandOutput,
  runIdentityCommand,
  savedFetchToken,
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
  const names = [fields.username, configured]
    .filter((name): name is string => !!name)
    .map((name) => name.toLowerCase())
  if (new Set(names).size > 1 || names.some((name) => !loginPattern.test(name)))
    throw new Error("Git's requested username conflicts with the configured repository account.")
  return names[0]
}

/** Older helper configurations omit the path. Never infer a target across multiple remotes. */
async function credentialRemote(
  fields: Record<string, string>,
  host: string,
  options: IdentityOptions
) {
  if (fields.path) {
    if (!/^[\w.-]+\/[\w.-]+\/?$/.test(fields.path)) return undefined
    return `https://${host}/${fields.path}`
  }
  const remotes = await httpsRemotes(host, options)
  return remotes.size === 1 ? remotes.values().next().value : undefined
}

/** Verify Git's requested login and the actual destination before returning a credential. */
export async function verifiedRequestedCredential(
  fields: Record<string, string>,
  host: string,
  options: IdentityOptions
): Promise<string> {
  assertGhCallAvailable()
  const remote = await credentialRemote(fields, host, options)
  if (!remote) return "quit=true\n\n"
  try {
    const account = await githubIdentities.resolve([], {
      ...options,
      account: fields.username,
      remote,
      permission: "pull",
    })
    if (fields.username && fields.username.toLowerCase() !== account.login.toLowerCase())
      return "quit=true\n\n"
    const env = account.environment()
    return gitReply(account.login, env.GH_TOKEN ?? env.GH_ENTERPRISE_TOKEN ?? "")
  } catch (error) {
    if (error instanceof GithubRepositoryAccessError && !fields.username) return "quit=true\n\n"
    throw error
  }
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
      // The named auth-token lookup below is local and works without a free call slot.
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
  if (!gh) return ""
  recordLocalCliCall()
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

/**
 * Use a slot when one is free, but never refuse the lookup. It reads local storage without contacting
 * GitHub, and Swiz resets other credential helpers, so an empty reply leaves Git without a login.
 */
function recordLocalCliCall(): void {
  try {
    reserveGhCall({ allowDuringIncident: true })
  } catch (error) {
    if (!(error instanceof GhCallLimitReached)) throw error
  }
}
