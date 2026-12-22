/** Repository-bound GitHub authentication. Tokens never enter configuration or hook output. */
import { randomUUID } from "node:crypto"
import { open, rename, rm, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse as parseYaml } from "yaml"
import { z } from "zod"
import { githubApiTarget } from "./gh-api-flags.ts"
import { GhCallLimitReached, reserveGhCall } from "./gh-call-window.ts"
import { GithubConnectionError, type GithubCredentials } from "./github-http.ts"
import {
  checkIdentitySignal,
  createGithubIdentityProbe,
  GithubIdentityTimeout,
  githubTokenName,
  type IdentityEnvironment,
  type IdentityRunner,
  identityRequestFailure,
  runIdentityCommand,
} from "./github-identity-probe.ts"
import { GithubNetworkError } from "./github-network.ts"
import {
  type GithubPermission,
  GithubRepositoryAccessError,
  type RepositoryAccess,
  repositoryAccess,
  repositoryOperand,
  repositoryRank,
} from "./github-repository-access.ts"
import { type SpawnWithTimeoutResult, spawnWithTimeout } from "./utils/process-utils.ts"
import { quotePosixShellArg } from "./utils/shell-patterns.ts"

export {
  GithubRepositoryAccessError,
  type IdentityEnvironment,
  type IdentityRunner,
  runIdentityCommand,
}
export interface IdentityOptions {
  cwd: string
  env?: IdentityEnvironment
  signal?: AbortSignal
  gitArgs?: string[]
  refresh?: boolean
  /** Only signing verification binds an account to the effective committer. */
  signing?: boolean
  account?: string
  remote?: string
  permission?: GithubPermission
}

export function identityCommandOutput(result: SpawnWithTimeoutResult, label: string): string {
  if (result.exitCode !== 0 || result.timedOut || result.aborted) {
    throw new Error(
      `${label} failed${result.timedOut || result.aborted ? " (time limit)" : ""}. Authentication/signing has not been verified.`
    )
  }
  return result.stdout.trim()
}

const TOKEN_NAMES = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]

export function cleanGithubEnvironment(env: IdentityEnvironment): IdentityEnvironment {
  const clean = { ...env }
  for (const name of [...TOKEN_NAMES, "GH_REPO", "GH_DEBUG", "DEBUG"]) delete clean[name]
  return { ...clean, GH_PROMPT_DISABLED: "1" }
}

export interface GithubAccount {
  host: string
  login: string
  id?: number
  email: string
  repository?: RepositoryAccess
  /** Keep credentials in a closure; serializing this object cannot expose them. */
  environment(base?: IdentityEnvironment): IdentityEnvironment
  api<T>(endpoint: string, signal?: AbortSignal): Promise<T>
}

function hostname(value: string): string {
  const host = value.toLowerCase()
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || host.includes("..")) {
    throw new Error(
      "GitHub host must be an unambiguous hostname without credentials, ports or paths."
    )
  }
  return host
}

function argumentValue(args: string[], names: string[]): string | undefined {
  const values = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    for (const name of names) {
      if (arg === name && args[i + 1] !== undefined) values.add(args[i + 1]!)
      else if (arg.startsWith(`${name}=`)) values.add(arg.slice(name.length + 1))
      else if (name.length === 2 && arg.startsWith(name) && arg !== name) values.add(arg.slice(2))
    }
  }
  if (values.size > 1) throw new Error(`GitHub command specifies conflicting ${names[0]} values.`)
  return values.values().next().value
}

function hostFromRepository(value: string): string | undefined {
  if (value.includes("://")) {
    const url = new URL(value)
    if (url.password || (url.protocol === "https:" && url.username) || url.port) {
      throw new Error("Credential-bearing or port-qualified GitHub URLs are not supported.")
    }
    if (!["https:", "ssh:"].includes(url.protocol))
      throw new Error("Unsupported GitHub URL protocol.")
    return hostname(url.hostname)
  }
  const scp = value.match(/^(?:[^/@:]+@)?([^/:]+):[^/].+/)
  if (scp) return hostname(scp[1]!)
  const parts = value.split("/")
  return parts.length === 3 ? hostname(parts[0]!) : undefined
}

function validateGithubArguments(args: string[]): void {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    const header =
      arg === "-H" || arg === "--header"
        ? args[++index]
        : arg.startsWith("--header=")
          ? arg.slice(9)
          : arg.startsWith("-H")
            ? arg.slice(2)
            : undefined
    if (header && /^(?:authorization|proxy-authorization|host)\s*:/i.test(header.trimStart()))
      throw new Error(
        "Explicit Authorization/Host headers cannot override the repository-selected GitHub account."
      )
    if (args[0] === "api" && arg.startsWith("http://"))
      throw new Error("Authenticated GitHub API requests require HTTPS.")
  }
}

export async function effectiveCommitterEmail(
  options: IdentityOptions,
  run: IdentityRunner = runIdentityCommand
): Promise<string> {
  const result = await run(["git", ...(options.gitArgs ?? []), "var", "GIT_COMMITTER_IDENT"], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    signal: options.signal,
  })
  const identity = identityCommandOutput(result, "Read effective Git committer identity")
  const email = identity.match(/<([^<>\s]+@[^<>\s]+)> \d+ [+-]\d+$/)?.[1]?.toLowerCase()
  if (!email)
    throw new Error("Set the intended Git user.email; no effective committer email is available.")
  return email
}

function hostFromApiUrl(args: string[]): string | undefined {
  if (args[0] !== "api") return undefined
  const url = githubApiTarget(args)?.endpoint
  const host = url?.startsWith("https://") ? hostFromRepository(url) : undefined
  if (host?.startsWith("api.") && (host === "api.github.com" || host.endsWith(".ghe.com")))
    return host.slice(4)
  return host
}

/** Resolve the destination before selecting any token, including explicit Enterprise hosts. */
function requestedDestination(args: string[], env: IdentityEnvironment) {
  validateGithubArguments(args)
  const explicit = argumentValue(args, ["--hostname"]) ?? env.GH_HOST
  const repository = argumentValue(args, ["--repo", "-R"]) ?? repositoryOperand(args) ?? env.GH_REPO
  const requested = repository ? hostFromRepository(repository) : undefined
  const apiHost = hostFromApiUrl(args)
  const hosts = [explicit && hostname(explicit), requested, apiHost].filter(Boolean) as string[]
  if (new Set(hosts).size > 1)
    throw new Error("GitHub command specifies conflicting destination hosts.")
  return { host: hosts[0], repository }
}

async function sshHostname(
  host: string,
  options: IdentityOptions,
  run: IdentityRunner
): Promise<string> {
  const resolved = await run(["ssh", "-G", host], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    signal: options.signal,
  })
  const actual =
    resolved.exitCode === 0 ? resolved.stdout.match(/^hostname (\S+)$/m)?.[1] : undefined
  return actual ? hostname(actual) : host
}

async function repositoryOrigin(
  options: IdentityOptions,
  run: IdentityRunner
): Promise<string | undefined> {
  const remote = await run(["git", ...(options.gitArgs ?? []), "remote", "get-url", "origin"], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    signal: options.signal,
  })
  if (remote.aborted || remote.timedOut) identityCommandOutput(remote, "Read GitHub origin")
  return remote.exitCode === 0 ? remote.stdout.trim() : undefined
}

async function originDestination(
  requested: { host?: string; repository?: string },
  options: IdentityOptions,
  run: IdentityRunner
) {
  const remote = await repositoryOrigin(options, run)
  if (!remote) return { host: requested.host ?? "github.com", repository: requested.repository }
  const host = hostFromRepository(remote)
  if (!host)
    throw new Error(
      "Cannot determine a GitHub host from origin. Specify --hostname or a host-qualified --repo."
    )
  const actual = remote.includes("@") ? await sshHostname(host, options, run) : host
  const destination = requested.host ?? actual
  const repository = requested.repository ?? (destination === actual ? remote : undefined)
  return { host: destination, repository }
}

async function githubDestination(
  args: string[],
  options: IdentityOptions,
  run: IdentityRunner
): Promise<{ host: string; repository?: string }> {
  const env = options.env ?? process.env
  if (options.remote) {
    const host = await githubRemoteHost(options.remote, options, run)
    if (!host) throw new Error("Cannot verify the GitHub destination of the Git operation.")
    return { host, repository: options.remote }
  }
  const requested = requestedDestination(args, env)
  const { host, repository } = requested
  if (host && (repository || options.signing)) return { host, repository }
  return await originDestination(requested, options, run)
}

async function destinationAccess(args: string[], options: IdentityOptions, run: IdentityRunner) {
  const { host, repository: base } = await githubDestination(args, options, run)
  const repository = options.signing
    ? undefined
    : await repositoryAccess(host, args, base, options, run)
  return { host, repository }
}

export async function githubHost(
  args: string[],
  options: IdentityOptions,
  run: IdentityRunner = runIdentityCommand
): Promise<string> {
  return (await githubDestination(args, options, run)).host
}

function githubConfigDirectory(env: IdentityEnvironment): string {
  return env.GH_CONFIG_DIR ?? join(env.XDG_CONFIG_HOME ?? join(env.HOME ?? "", ".config"), "gh")
}

export function isGithubCloudHost(host: string): boolean {
  return host === "github.com" || /^(?:[a-z0-9-]+\.)+ghe\.com$/.test(host)
}

export async function configuredGithubHost(
  host: string,
  env: IdentityEnvironment = process.env
): Promise<boolean> {
  if (isGithubCloudHost(host)) return true
  try {
    const hosts = z
      .record(z.string(), z.object({}))
      .parse(parseYaml(await Bun.file(join(githubConfigDirectory(env), "hosts.yml")).text()))
    return Object.hasOwn(hosts, host)
  } catch {
    return false
  }
}

/** Git-only hooks apply to GitHub origins and configured Enterprise hosts, without probing other servers. */
export async function isGithubRepository(
  options: IdentityOptions,
  run: IdentityRunner = runIdentityCommand
): Promise<boolean> {
  return !!(await githubRepositoryHost(options, run))
}

export async function githubRepositoryHost(
  options: IdentityOptions,
  run: IdentityRunner = runIdentityCommand
): Promise<string | undefined> {
  return githubRemoteHost(await repositoryOrigin(options, run), options, run)
}

/** Resolve the actual Git destination, including SSH aliases, without contacting it. */
export async function githubRemoteHost(
  url: string | undefined,
  options: IdentityOptions,
  run: IdentityRunner = runIdentityCommand
): Promise<string | undefined> {
  const env = options.env ?? process.env
  if (!url || /^(?:\/|\.{1,2}\/|file:)/.test(url)) return undefined
  const parsed = hostFromRepository(url)
  if (!parsed) return undefined
  const host =
    url.includes("@") && !url.startsWith("https:")
      ? await sshHostname(parsed, options, run)
      : parsed
  return (await configuredGithubHost(host, env)) ? host : undefined
}

const emailSchema = z.object({ email: z.string(), verified: z.boolean() })
const profileSchema = z.object({ login: z.string().min(1), id: z.number().int().positive() })
const savedAccountsSchema = z.object({
  hosts: z.record(z.string(), z.array(z.object({ login: z.string() }))),
})
const emailKeySchema = z
  .object({ revoked: z.boolean(), emails: z.array(emailSchema) })
  .passthrough()
const savedHostSchema = z.object({
  user: z.string().min(1).optional(),
  oauth_token: z.string().optional(),
  users: z.record(z.string().min(1), z.unknown()).optional(),
})

/** Enumerate local logins only; every token is still verified against GitHub below. */
async function savedGithubAccounts(
  host: string,
  env: IdentityEnvironment
): Promise<Array<{ login: string; token?: string }> | undefined> {
  try {
    const hosts = z
      .record(z.string(), savedHostSchema)
      .parse(parseYaml(await Bun.file(join(githubConfigDirectory(env), "hosts.yml")).text()))
    const saved = hosts[host]
    if (!saved) return []
    if (!saved.user && !saved.users) return undefined
    const logins = new Set([...Object.keys(saved.users ?? {}), ...(saved.user ? [saved.user] : [])])
    return [...logins].map((login) => {
      const user = saved.users?.[login]
      const token =
        user &&
        typeof user === "object" &&
        "oauth_token" in user &&
        typeof user.oauth_token === "string"
          ? user.oauth_token
          : undefined
      return { login, token: token || (saved.user === login ? saved.oauth_token : undefined) }
    })
  } catch (error) {
    const names =
      githubTokenName(host) === "GH_TOKEN" ? TOKEN_NAMES.slice(0, 2) : TOKEN_NAMES.slice(2)
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && names.some((name) => env[name]))
      return []
    return undefined
  }
}

function parsePages<T>(schema: z.ZodType<T>, output: string): T[] {
  return z
    .array(z.union([schema, z.array(schema)]))
    .parse(JSON.parse(output))
    .flat() as T[]
}

function verifiedEmail(entries: z.infer<typeof emailSchema>[], email: string): boolean {
  return entries.some((entry) => entry.verified && entry.email.toLowerCase() === email)
}

function noreplyMatches(email: string, user: { id: number; login: string }): boolean {
  const match = email.match(/^(?:(\d+)\+)?([^@]+)@users\.noreply\.github\.com$/)
  return (
    !!match && (match[1] ? match[1] === String(user.id) : match[2] === user.login.toLowerCase())
  )
}

interface AccountCandidate {
  login?: string
  token: string
}
interface SelectedCandidate extends AccountCandidate {
  login: string
  id: number
  rank: number
}
interface SelectionContext {
  host: string
  email: string
  repository?: RepositoryAccess
  base: IdentityEnvironment
  clean: IdentityEnvironment
  /** Per resolution. A failed login must not hide a different, verified signer. */
  failures: Set<string>
  verifiedKeyResponses: Map<string, z.infer<typeof emailKeySchema>[]>
  execute(args: string[], env?: IdentityEnvironment): Promise<SpawnWithTimeoutResult>
}

function includeEnvironmentTokens(ctx: SelectionContext, candidates: (AccountCandidate | null)[]) {
  const publicHost = githubTokenName(ctx.host) === "GH_TOKEN"
  const names = publicHost ? TOKEN_NAMES.slice(0, 2) : TOKEN_NAMES.slice(2)
  const useAmbient = !ctx.repository?.login || !candidates.some(Boolean)
  if (useAmbient && (ctx.host === "github.com" || ctx.base.GH_HOST === ctx.host)) {
    for (const name of names) {
      if (ctx.base[name]) candidates.unshift({ token: ctx.base[name]! })
    }
  }
}

async function accountCandidates(ctx: SelectionContext): Promise<AccountCandidate[]> {
  let accounts = await savedGithubAccounts(ctx.host, ctx.base)
  if (accounts === undefined) {
    const status = await ctx.execute(["auth", "status", "--hostname", ctx.host, "--json", "hosts"])
    try {
      accounts = savedAccountsSchema.parse(JSON.parse(status.stdout)).hosts[ctx.host] ?? []
    } catch {
      /* An explicitly supplied token can still be verified. */
      accounts = []
    }
  }
  const candidates = await Promise.all(
    accounts.map(async ({ login, token: savedToken }): Promise<AccountCandidate | null> => {
      if (ctx.repository?.login && login.toLowerCase() !== ctx.repository.login) return null
      if (savedToken) return { login, token: savedToken }
      const token = await ctx.execute(["auth", "token", "--hostname", ctx.host, "--user", login])
      return token.exitCode === 0 && token.stdout.trim()
        ? { login, token: token.stdout.trim() }
        : null
    })
  )
  includeEnvironmentTokens(ctx, candidates)
  // Preserve the saved login check when a token is also present in the environment.
  const available = candidates.filter((item) => item !== null)
  return [...new Map(available.map((item) => [item.token, item])).values()]
}

async function candidateEmailMatches(
  ctx: SelectionContext,
  user: z.infer<typeof profileSchema>,
  env: IdentityEnvironment
): Promise<boolean> {
  if (ctx.host === "github.com" && noreplyMatches(ctx.email, user)) return true
  const emails = await ctx.execute(
    ["api", "--hostname", ctx.host, "user/emails?per_page=100", "--paginate", "--slurp"],
    env
  )
  if (emails.exitCode === 0) return verifiedEmail(parsePages(emailSchema, emails.stdout), ctx.email)
  ctx.failures.add(identityRequestFailure("/user/emails", emails))
  const keys = await ctx.execute(
    [
      "api",
      "--hostname",
      ctx.host,
      `users/${user.login}/gpg_keys?per_page=100`,
      "--paginate",
      "--slurp",
    ],
    env
  )
  if (keys.exitCode !== 0) {
    ctx.failures.add(identityRequestFailure("/users/{username}/gpg_keys", keys))
    return false
  }
  const parsed = parsePages(emailKeySchema, keys.stdout)
  const matches = parsed.some((key) => !key.revoked && verifiedEmail(key.emails, ctx.email))
  if (matches) ctx.verifiedKeyResponses.set(user.login.toLowerCase(), parsed)
  return matches
}

async function matchRepository(
  ctx: SelectionContext,
  target: RepositoryAccess,
  account: Required<AccountCandidate> & { id: number },
  env: IdentityEnvironment
): Promise<SelectedCandidate | null> {
  if (target.login && target.login !== account.login.toLowerCase()) return null
  const result = await ctx.execute(["api", "--hostname", ctx.host, `repos/${target.slug}`], env)
  if (result.exitCode !== 0) {
    if (/\bHTTP 404\b/.test(result.stderr)) return null
    throw new GithubRepositoryAccessError(
      `Could not verify ${target.permission} access to ${ctx.host}/${target.slug} for ${account.login}.`
    )
  }
  const rank = repositoryRank(target, account.login, result.stdout, account.id)
  return rank === undefined ? null : { ...account, rank }
}

function verifiedProfile(candidate: AccountCandidate, result: SpawnWithTimeoutResult) {
  if (result.exitCode !== 0) return identityRequestFailure("/user", result)
  try {
    const user = profileSchema.parse(JSON.parse(result.stdout))
    if (!candidate.login || user.login.toLowerCase() === candidate.login.toLowerCase()) return user
    return "GET /user returned a different login than the saved account."
  } catch {
    return "GET /user returned an invalid response."
  }
}

function isProbeFailure(error: Error): boolean {
  return (
    error instanceof GhCallLimitReached ||
    error instanceof GithubIdentityTimeout ||
    error instanceof GithubNetworkError ||
    error instanceof GithubConnectionError
  )
}

async function matchCandidate(
  ctx: SelectionContext,
  candidate: AccountCandidate
): Promise<SelectedCandidate | null> {
  const env = { ...ctx.clean, [githubTokenName(ctx.host)]: candidate.token }
  const profile = await ctx.execute(["api", "--hostname", ctx.host, "user"], env)
  const user = verifiedProfile(candidate, profile)
  if (typeof user === "string") {
    if (ctx.repository && !ctx.repository.login)
      throw new GithubRepositoryAccessError(
        `Could not verify an authenticated account for ${ctx.host}/${ctx.repository.slug}. ${user}`
      )
    ctx.failures.add(user)
    return null
  }
  const account = { token: candidate.token, login: user.login, id: user.id }
  if (ctx.repository) return matchRepository(ctx, ctx.repository, account, env)
  try {
    return (await candidateEmailMatches(ctx, user, env)) ? { ...account, rank: 0 } : null
  } catch (error) {
    if (error instanceof Error && isProbeFailure(error)) throw error
    ctx.failures.add("GitHub returned an invalid response while checking verified emails.")
    return null
  }
}

function noAccountReason(ctx: SelectionContext): string {
  // Parallel probes can finish in any order. Collapse duplicates and bound the hook message.
  const details = [...ctx.failures].sort().slice(0, 4).join(" ")
  if (ctx.repository) {
    const { permission, slug, login } = ctx.repository
    return `No verified ${permission} access to ${ctx.host}/${slug} for ${login ?? "any authenticated account"}. ${details}`.trimEnd()
  }
  if (details)
    return `${details} No authenticated GitHub account could be confirmed for signing on ${ctx.host}.`
  return `No authenticated GitHub account on ${ctx.host} has verified committer email ${ctx.email}. Check Git user.email and gh auth login for the intended account, then retry. Global account switching is unnecessary.`
}

async function selectionInputs(args: string[], options: IdentityOptions, probe: IdentityRunner) {
  const env = options.env ?? process.env
  const config = githubConfigDirectory(env)
  const [{ host, repository }, committer, modified] = await Promise.all([
    destinationAccess(args, options, probe),
    effectiveCommitterEmail(options, probe).catch((error: Error) => error),
    stat(join(config, "hosts.yml"))
      .then((value) => value.mtimeMs)
      .catch(() => 0),
  ])
  checkIdentitySignal(options.signal)
  if (!repository && committer instanceof Error) throw committer
  const email = typeof committer === "string" ? committer : ""
  const key = JSON.stringify([
    host,
    email,
    repository,
    options.cwd,
    config,
    modified,
    TOKEN_NAMES.map((name) => Bun.hash(env[name] ?? "").toString()),
    env.GH_HOST,
    env.PATH,
  ])
  return { host, email, repository, key }
}

interface CacheEntry {
  expires: number
  account: Promise<GithubAccount>
}

export class GithubIdentityResolver {
  private cache = new Map<string, CacheEntry>()
  constructor(private run?: IdentityRunner) {}

  clear(): void {
    this.cache.clear()
  }

  async resolve(args: string[], options: IdentityOptions): Promise<GithubAccount> {
    const probe = createGithubIdentityProbe(this.run)
    const { host, email, repository, key } = await selectionInputs(args, options, probe)
    const cached = this.cache.get(key)
    if (!options.refresh && cached && cached.expires > Date.now()) return cached.account
    const account = this.select(host, email, options, probe, repository)
    this.cache.set(key, { expires: Date.now() + 60_000, account })
    if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value!)
    try {
      return await account
    } catch (error) {
      if (this.cache.get(key)?.account === account) this.cache.delete(key)
      if (error instanceof GithubConnectionError)
        throw new GithubConnectionError(
          `GitHub identity verification is unavailable. ${error.message}`
        )
      throw error
    }
  }

  private async select(
    host: string,
    email: string,
    options: IdentityOptions,
    probe: IdentityRunner,
    repository?: RepositoryAccess
  ): Promise<GithubAccount> {
    const base = options.env ?? process.env
    const clean = { ...cleanGithubEnvironment(base), GH_HOST: host }
    const ctx: SelectionContext = {
      host,
      email,
      repository,
      base,
      clean,
      failures: new Set(),
      execute: (args, env = clean) =>
        probe(["gh", ...args], { cwd: options.cwd, env, signal: options.signal }),
      verifiedKeyResponses: new Map(),
    }
    const candidates = await accountCandidates(ctx)
    const matches = await Promise.all(candidates.map((candidate) => matchCandidate(ctx, candidate)))
    const best = Math.max(...matches.map((account) => account?.rank ?? -1))
    const accounts = [
      ...new Map(
        matches
          .filter((candidate): candidate is SelectedCandidate => candidate?.rank === best)
          .map((candidate) => [candidate.login.toLowerCase(), candidate])
      ).values(),
    ]
    checkIdentitySignal(options.signal)
    if (!repository && !candidates.length)
      throw new Error(
        `No GitHub credentials were available for ${host}. Check gh auth status for the intended account.`
      )
    if (repository && accounts.length !== 1) {
      const target = `${host}/${repository.slug}`
      throw new GithubRepositoryAccessError(
        accounts.length
          ? `Ambiguous GitHub accounts for ${target}. Use swiz gh --account LOGIN or configure the credential username for this URL.`
          : noAccountReason(ctx)
      )
    }
    if (accounts.length !== 1)
      throw new Error(
        accounts.length
          ? `More than one saved GitHub account matches ${email} on ${host}; resolve the ambiguous identity before continuing.`
          : noAccountReason(ctx)
      )
    const selected = accounts[0]!
    const keyEndpoint = `users/${selected.login}/gpg_keys?per_page=100`
    let selectedKeys = ctx.verifiedKeyResponses.get(selected.login.toLowerCase())
    const environment = (env: IdentityEnvironment = base): IdentityEnvironment => ({
      ...cleanGithubEnvironment(env),
      ...(env.GH_REPO ? { GH_REPO: env.GH_REPO } : {}),
      GH_HOST: host,
      [githubTokenName(host)]: selected.token,
    })
    return {
      host,
      email,
      repository,
      login: selected.login,
      id: selected.id,
      environment,
      api: async <T>(endpoint: string, signal?: AbortSignal): Promise<T> => {
        const keys = selectedKeys
        selectedKeys = undefined
        checkIdentitySignal(signal)
        // Reuse the response only within the same verification operation. A later
        // call has its own signal and must fetch current uploaded keys again.
        if (keys && signal && signal === options.signal && endpoint === keyEndpoint) {
          return structuredClone(keys) as T
        }
        const result = await createGithubIdentityProbe(this.run)(
          ["gh", "api", "--hostname", host, endpoint, "--paginate", "--slurp"],
          {
            cwd: options.cwd,
            env: environment(),
            signal,
          }
        )
        if (result.exitCode !== 0 && endpoint === keyEndpoint)
          throw new Error(identityRequestFailure("/users/{username}/gpg_keys", result))
        const parsed = JSON.parse(identityCommandOutput(result, "Read selected GitHub account"))
        return (Array.isArray(parsed) ? parsed.flat() : parsed) as T
      },
    }
  }
}

export const githubIdentities = new GithubIdentityResolver()

export interface NamedFetchAccount {
  host: string
  slug: string
  login: string
  token: string
}

/** Read just this saved account. Ambient tokens and the active CLI account cannot select it. */
export async function savedFetchToken(
  host: string,
  login: string,
  options: IdentityOptions,
  binding?: string
): Promise<string> {
  const env = cleanGithubEnvironment(options.env ?? process.env)
  const accounts = await savedGithubAccounts(host, env)
  const entry = accounts?.find((account) => account.login.toLowerCase() === login.toLowerCase())
  if (entry?.token) return entry.token
  if (!accounts || entry) {
    options.signal?.throwIfAborted()
    reserveGhCall(binding)
    const result = await spawnWithTimeout(
      ["gh", "auth", "token", "--hostname", host, "--user", login],
      { cwd: options.cwd, env, signal: options.signal, timeoutMs: 2_000 }
    )
    const token = identityCommandOutput(result, `Read the saved credential for ${host}/${login}`)
    if (token) return token
  }
  throw new Error(
    `The saved GitHub credential for ${host}/${login} is unavailable. Verify that account before fetching.`
  )
}

/** A timeout can defer this named read only before GitHub has rejected any part of its identity. */
export async function verifyNamedFetchAccount(
  account: NamedFetchAccount,
  options: IdentityOptions
): Promise<void> {
  let denied = false
  const probe = createGithubIdentityProbe(undefined, false, {
    timeoutMs: 2_500,
    onRemoteTimeout() {
      options.signal?.throwIfAborted()
      if (denied) throw new Error("GitHub rejected the configured account during verification.")
      throw new GithubIdentityTimeout(true)
    },
  })
  const base = options.env ?? process.env
  const clean = cleanGithubEnvironment(base)
  const failures = new Set<string>()
  const match = await matchCandidate(
    {
      ...account,
      email: "",
      repository: { slug: account.slug, permission: "pull", login: account.login },
      base,
      clean,
      failures,
      verifiedKeyResponses: new Map(),
      async execute(args, env = clean) {
        const result = await probe(["gh", ...args], {
          cwd: options.cwd,
          env,
          signal: options.signal,
        })
        if (result.exitCode !== 0) denied = true
        return result
      },
    },
    account
  )
  if (!match)
    throw new Error(
      `GitHub did not verify the configured account ${account.login} for ${account.host}/${account.slug}. ${[...failures].join(" ") || "Check the origin's credential username and repository access."}`
    )
}

/** A pretool hook cannot inject credentials into its parent shell. Verify bare gh as it will run. */
export async function verifyDirectGithubAccount(
  account: GithubAccount,
  options: IdentityOptions,
  run?: IdentityRunner
): Promise<void> {
  const env: IdentityEnvironment = { ...(options.env ?? process.env), GH_PROMPT_DISABLED: "1" }
  delete env.GH_DEBUG
  delete env.DEBUG
  const result = await createGithubIdentityProbe(run, true)(
    ["gh", "api", "--hostname", account.host, "user", "--jq", ".login"],
    {
      cwd: options.cwd,
      env,
      signal: options.signal,
    }
  )
  if (result.exitCode !== 0 || result.stdout.trim().toLowerCase() !== account.login.toLowerCase())
    throw new Error(
      `Plain gh is not verified as ${account.host}/${account.login} for ${account.repository?.slug ?? account.email}. Retry this command as swiz gh with the same arguments; it selects the matching account automatically.`
    )
  if (account.repository) {
    const repo = await createGithubIdentityProbe(run, true)(
      ["gh", "api", "--hostname", account.host, `repos/${account.repository.slug}`],
      { cwd: options.cwd, env, signal: options.signal }
    )
    if (
      repo.exitCode !== 0 ||
      repositoryRank(account.repository, account.login, repo.stdout, account.id) === undefined
    )
      throw new Error("Plain gh lacks verified repository access. Retry with swiz gh.")
  }
}

/** Prepare one gh subprocess. Charge it after identity discovery, which counts its own calls. */
export async function githubEnvironment(
  args: string[],
  cwd: string,
  env: IdentityEnvironment = process.env,
  signal?: AbortSignal
): Promise<IdentityEnvironment> {
  const account = await githubIdentities.resolve(args, {
    cwd,
    env,
    signal: AbortSignal.any([AbortSignal.timeout(4_000), ...(signal ? [signal] : [])]),
  })
  signal?.throwIfAborted()
  reserveGhCall()
  return account.environment(env)
}

export function githubCredentials(account: GithubAccount): GithubCredentials {
  return {
    host: account.host,
    token: account.environment({})[githubTokenName(account.host)]!,
  }
}

/** Bind a cache lookup and any native request on a miss to the same verified account. */
export async function githubQueryIdentity(
  args: string[],
  cwd: string
): Promise<{ account: GithubAccount; key: string }> {
  const account = await githubIdentities.resolve(args, { cwd, signal: AbortSignal.timeout(4_000) })
  const identity = [account.host, account.login, account.email]
  if (account.repository) identity.push(account.repository.slug)
  return { account, key: JSON.stringify(identity) }
}

export async function githubIdentityCacheKey(args: string[], cwd: string): Promise<string> {
  return (await githubQueryIdentity(args, cwd)).key
}

/** Back up the owning config before changing repository settings; never touch managed hooks. */
async function repositoryConfigPath(
  options: IdentityOptions,
  scope: "--local" | "--worktree",
  run: IdentityRunner
): Promise<string> {
  const args =
    scope === "--worktree"
      ? ["rev-parse", "--path-format=absolute", "--git-path", "config.worktree"]
      : ["rev-parse", "--path-format=absolute", "--git-common-dir"]
  const result = await run(["git", ...(options.gitArgs ?? []), ...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    signal: options.signal,
  })
  const directory = identityCommandOutput(result, "Resolve repository config")
  return scope === "--worktree"
    ? resolve(options.cwd, directory)
    : resolve(options.cwd, directory, "config")
}

export async function backupRepositoryConfig(
  options: IdentityOptions,
  scope: "--local" | "--worktree",
  run: IdentityRunner = runIdentityCommand
): Promise<void> {
  const path = await repositoryConfigPath(options, scope, run)
  if (options.signal?.aborted) throw new Error("Repository config update cancelled.")
  const file = Bun.file(path)
  if (await file.exists()) await Bun.write(`${path}.swiz-identity.bak`, file, { mode: 0o600 })
}

/** Respect Git's lock protocol and publish related repository settings in one update. */
export async function updateRepositoryGitConfig(
  options: IdentityOptions,
  run: IdentityRunner,
  changes: string[][],
  label: string
): Promise<void> {
  const path = await repositoryConfigPath(options, "--local", run)
  const lockPath = `${path}.lock`
  const lock = await open(lockPath, "wx", 0o600)
  const temporary = `${path}.swiz-${randomUUID()}`
  let published = false
  try {
    const original = Bun.file(path)
    await Bun.write(temporary, original, { mode: 0o600 })
    await Bun.write(`${path}.swiz-identity.bak`, original, { mode: 0o600 })
    for (const args of changes) {
      identityCommandOutput(
        await run(["git", "config", "--file", temporary, ...args], {
          cwd: options.cwd,
          env: options.env ?? process.env,
          signal: options.signal,
        }),
        label
      )
    }
    if (options.signal?.aborted) throw new Error("Repository config update cancelled.")
    await Bun.write(lockPath, Bun.file(temporary))
    await lock.chmod((await stat(path)).mode & 0o777)
    await lock.sync()
    await rename(lockPath, path)
    published = true
  } finally {
    await lock.close()
    await Promise.all([
      rm(temporary, { force: true }),
      rm(`${temporary}.lock`, { force: true }),
      ...(!published ? [rm(lockPath, { force: true })] : []),
    ])
  }
}

/** The helper verifies access for each requested Git destination, including linked worktrees. */
export function githubCredentialHelper(): string {
  const entry = fileURLToPath(new URL("./github-credential.ts", import.meta.url))
  return `!${quotePosixShellArg(process.execPath)} ${quotePosixShellArg(entry)}`
}

export async function configureGithubCredentialHelper(
  account: GithubAccount,
  options: IdentityOptions,
  run: IdentityRunner = runIdentityCommand
): Promise<boolean> {
  const helper = githubCredentialHelper()
  const key = `credential.https://${account.host}.helper`
  const command = (args: string[]) =>
    run(["git", ...(options.gitArgs ?? []), "config", ...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      signal: options.signal,
    })
  const pathKey = `credential.https://${account.host}.useHttpPath`
  const [existing, paths] = await Promise.all([
    command(["--local", "--get-all", key]),
    command(["--local", "--bool", "--get", pathKey]),
  ])
  for (const result of [existing, paths]) {
    if (![0, 1].includes(result.exitCode ?? -1))
      identityCommandOutput(result, "Read repository credential helper")
  }
  if (existing.stdout.trim() === helper && paths.stdout.trim() === "true") return false
  await updateRepositoryGitConfig(
    options,
    run,
    [
      ["--replace-all", key, ""],
      ["--add", key, helper],
      ["--replace-all", pathKey, "true"],
    ],
    "Configure repository host credential helper"
  )
  return true
}
