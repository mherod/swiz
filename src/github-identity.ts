/** Repository-bound GitHub authentication. Tokens never enter configuration or hook output. */
import { randomUUID } from "node:crypto"
import { open, rename, rm, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse as parseYaml } from "yaml"
import { z } from "zod"
import { GhCallLimitReached, reserveGhCall } from "./gh-call-window.ts"
import { acquireGhSlot } from "./gh-rate-limit.ts"
import { observeGhResult } from "./gh-response.ts"
import { timeIdentityCommand } from "./github-identity-timing.ts"
import { type SpawnWithTimeoutResult, spawnWithTimeout } from "./utils/process-utils.ts"
import { quotePosixShellArg } from "./utils/shell-patterns.ts"

export type IdentityEnvironment = Record<string, string | undefined>
export interface IdentityOptions {
  cwd: string
  env?: IdentityEnvironment
  signal?: AbortSignal
  gitArgs?: string[]
  refresh?: boolean
}
export type IdentityRunner = (
  args: string[],
  options: { cwd: string; env: IdentityEnvironment; signal?: AbortSignal; stdin?: string }
) => Promise<SpawnWithTimeoutResult>

export const runIdentityCommand: IdentityRunner = async (args, options) => {
  if (args[0] === "gh" && !options.signal?.aborted) reserveGhCall()
  const result = await timeIdentityCommand(args, (onSpawn) =>
    spawnWithTimeout(args, { ...options, timeoutMs: 8_000, sigkillGraceMs: 100, onSpawn })
  )
  if (args[0] === "gh" && !result.timedOut && !result.aborted) observeGhResult(result)
  return result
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

function tokenName(host: string): string {
  return host === "github.com" || host.endsWith(".ghe.com") ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN"
}

export interface GithubAccount {
  host: string
  login: string
  email: string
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
  for (let i = 0; i < args.length; i++) {
    for (const name of names) {
      if (args[i] === name) return args[i + 1]
      if (args[i]?.startsWith(`${name}=`)) return args[i]!.slice(name.length + 1)
    }
  }
  return undefined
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
    if (header && /^(?:authorization|host)\s*:/i.test(header))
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

/** Resolve the destination before selecting any token, including explicit Enterprise hosts. */
function requestedHost(args: string[], env: IdentityEnvironment): string | undefined {
  validateGithubArguments(args)
  const explicit = argumentValue(args, ["--hostname"]) ?? env.GH_HOST
  const repository = argumentValue(args, ["--repo", "-R"]) ?? env.GH_REPO
  const requested = repository ? hostFromRepository(repository) : undefined
  const apiUrl = args[0] === "api" ? args.find((arg) => arg.startsWith("https://")) : undefined
  const apiHostname = apiUrl ? hostFromRepository(apiUrl) : undefined
  const apiHost = apiHostname === "api.github.com" ? "github.com" : apiHostname
  const hosts = [explicit && hostname(explicit), requested, apiHost].filter(Boolean) as string[]
  if (new Set(hosts).size > 1)
    throw new Error("GitHub command specifies conflicting destination hosts.")
  return hosts[0]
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

export async function githubHost(
  args: string[],
  options: IdentityOptions,
  run: IdentityRunner = runIdentityCommand
): Promise<string> {
  const env = options.env ?? process.env
  const requested = requestedHost(args, env)
  if (requested) return requested
  const remote = await repositoryOrigin(options, run)
  if (!remote) return "github.com"
  const host = hostFromRepository(remote)
  if (!host)
    throw new Error(
      "Cannot determine a GitHub host from origin. Specify --hostname or a host-qualified --repo."
    )
  if (remote.includes("@") && !remote.startsWith("https:")) {
    return sshHostname(host, options, run)
  }
  return host
}

function githubConfigDirectory(env: IdentityEnvironment): string {
  return env.GH_CONFIG_DIR ?? join(env.XDG_CONFIG_HOME ?? join(env.HOME ?? "", ".config"), "gh")
}

async function configuredGithubHost(host: string, env: IdentityEnvironment): Promise<boolean> {
  if (host === "github.com" || host.endsWith(".ghe.com")) return true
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
  const env = options.env ?? process.env
  const url = await repositoryOrigin(options, run)
  if (!url || /^(?:\/|\.{1,2}\/|file:)/.test(url)) return false
  const parsed = hostFromRepository(url)
  if (!parsed) return false
  const host =
    url.includes("@") && !url.startsWith("https:")
      ? await sshHostname(parsed, options, run)
      : parsed
  return configuredGithubHost(host, env)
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
  users: z.record(z.string().min(1), z.unknown()).optional(),
})

/** Enumerate local logins only; every token is still verified against GitHub below. */
async function savedGithubLogins(
  host: string,
  env: IdentityEnvironment
): Promise<string[] | undefined> {
  try {
    const hosts = z
      .record(z.string(), savedHostSchema)
      .parse(parseYaml(await Bun.file(join(githubConfigDirectory(env), "hosts.yml")).text()))
    const saved = hosts[host]
    if (!saved) return []
    if (!saved.user && !saved.users) return undefined
    return [...new Set([...Object.keys(saved.users ?? {}), ...(saved.user ? [saved.user] : [])])]
  } catch {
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
}
interface SelectionContext {
  host: string
  email: string
  base: IdentityEnvironment
  clean: IdentityEnvironment
  verifiedKeyResponses: Map<string, z.infer<typeof emailKeySchema>[]>
  execute(args: string[], env?: IdentityEnvironment): Promise<SpawnWithTimeoutResult>
}

async function accountCandidates(ctx: SelectionContext): Promise<AccountCandidate[]> {
  let logins = await savedGithubLogins(ctx.host, ctx.base)
  if (logins === undefined) {
    const status = await ctx.execute(["auth", "status", "--hostname", ctx.host, "--json", "hosts"])
    try {
      logins = (savedAccountsSchema.parse(JSON.parse(status.stdout)).hosts[ctx.host] ?? []).map(
        ({ login }) => login
      )
    } catch {
      /* An explicitly supplied token can still be verified. */
      logins = []
    }
  }
  const candidates = await Promise.all(
    logins.map(async (login): Promise<AccountCandidate | null> => {
      const token = await ctx.execute(["auth", "token", "--hostname", ctx.host, "--user", login])
      return token.exitCode === 0 && token.stdout.trim()
        ? { login, token: token.stdout.trim() }
        : null
    })
  )
  const publicHost = tokenName(ctx.host) === "GH_TOKEN"
  const names = publicHost ? TOKEN_NAMES.slice(0, 2) : TOKEN_NAMES.slice(2)
  for (const name of names)
    if (ctx.base[name] && (publicHost || ctx.base.GH_HOST === ctx.host))
      candidates.push({ token: ctx.base[name]! })
  return [
    ...new Map(
      candidates.filter((item) => item !== null).map((item) => [item.token, item])
    ).values(),
  ]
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
  if (keys.exitCode !== 0) return false
  const parsed = parsePages(emailKeySchema, keys.stdout)
  const matches = parsed.some((key) => !key.revoked && verifiedEmail(key.emails, ctx.email))
  if (matches) ctx.verifiedKeyResponses.set(user.login.toLowerCase(), parsed)
  return matches
}

async function matchCandidate(
  ctx: SelectionContext,
  candidate: AccountCandidate
): Promise<SelectedCandidate | null> {
  const env = { ...ctx.clean, [tokenName(ctx.host)]: candidate.token }
  const profile = await ctx.execute(["api", "--hostname", ctx.host, "user"], env)
  if (profile.exitCode !== 0) return null
  try {
    const user = profileSchema.parse(JSON.parse(profile.stdout))
    if (candidate.login && user.login.toLowerCase() !== candidate.login.toLowerCase()) return null
    return (await candidateEmailMatches(ctx, user, env))
      ? { ...candidate, login: user.login }
      : null
  } catch (error) {
    if (error instanceof GhCallLimitReached) throw error
    return null
  }
}

interface CacheEntry {
  expires: number
  account: Promise<GithubAccount>
}

export class GithubIdentityResolver {
  private cache = new Map<string, CacheEntry>()
  constructor(private run: IdentityRunner = runIdentityCommand) {}

  clear(): void {
    this.cache.clear()
  }

  async resolve(args: string[], options: IdentityOptions): Promise<GithubAccount> {
    const [host, email] = await Promise.all([
      githubHost(args, options, this.run),
      effectiveCommitterEmail(options, this.run),
    ])
    const env = options.env ?? process.env
    const config = githubConfigDirectory(env)
    const modified = await stat(join(config, "hosts.yml"))
      .then((value) => value.mtimeMs)
      .catch(() => 0)
    const key = JSON.stringify([
      host,
      email,
      config,
      modified,
      TOKEN_NAMES.map((name) => Bun.hash(env[name] ?? "").toString()),
      env.PATH,
    ])
    const cached = this.cache.get(key)
    if (!options.refresh && cached && cached.expires > Date.now()) return cached.account
    const account = this.select(host, email, options)
    this.cache.set(key, { expires: Date.now() + 60_000, account })
    if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value!)
    try {
      return await account
    } catch (error) {
      this.cache.delete(key)
      throw error
    }
  }

  private async select(
    host: string,
    email: string,
    options: IdentityOptions
  ): Promise<GithubAccount> {
    const base = options.env ?? process.env
    const clean = { ...cleanGithubEnvironment(base), GH_HOST: host }
    const execute = async (args: string[], env = clean) => {
      if (args[0] === "api") await acquireGhSlot({ identityProbe: true, signal: options.signal })
      return this.run(["gh", ...args], {
        cwd: options.cwd,
        env,
        signal: options.signal,
      })
    }
    const ctx: SelectionContext = {
      host,
      email,
      base,
      clean,
      execute,
      verifiedKeyResponses: new Map(),
    }
    const candidates = await accountCandidates(ctx)
    const matches = await Promise.all(candidates.map((candidate) => matchCandidate(ctx, candidate)))
    const accounts = [
      ...new Map(
        matches
          .filter((candidate) => candidate !== null)
          .map((candidate) => [candidate.login.toLowerCase(), candidate])
      ).values(),
    ]
    if (options.signal?.aborted)
      throw new Error(
        "GitHub identity verification exceeded its time limit. Retry the standalone identity check when authentication/network access is ready."
      )
    if (accounts.length !== 1)
      throw new Error(
        accounts.length
          ? `More than one saved GitHub account matches ${email} on ${host}; resolve the ambiguous identity before continuing.`
          : `No authenticated GitHub account on ${host} has verified committer email ${email}. Check Git user.email and gh auth login for the intended account, then retry. Global account switching is unnecessary.`
      )
    const selected = accounts[0]!
    let selectedKeys = ctx.verifiedKeyResponses.get(selected.login.toLowerCase())
    const environment = (env: IdentityEnvironment = base): IdentityEnvironment => ({
      ...cleanGithubEnvironment(env),
      ...(env.GH_REPO ? { GH_REPO: env.GH_REPO } : {}),
      GH_HOST: host,
      [tokenName(host)]: selected.token,
    })
    return {
      host,
      email,
      login: selected.login,
      environment,
      api: async <T>(endpoint: string, signal?: AbortSignal): Promise<T> => {
        const keys = selectedKeys
        selectedKeys = undefined
        signal?.throwIfAborted()
        // Reuse the response only within the same verification operation. A later
        // call has its own signal and must fetch current uploaded keys again.
        if (
          keys &&
          signal &&
          signal === options.signal &&
          endpoint === `users/${selected.login}/gpg_keys?per_page=100`
        ) {
          return structuredClone(keys) as T
        }
        await acquireGhSlot({ identityProbe: true, signal })
        const result = await this.run(
          ["gh", "api", "--hostname", host, endpoint, "--paginate", "--slurp"],
          {
            cwd: options.cwd,
            env: environment(),
            signal,
          }
        )
        const parsed = JSON.parse(identityCommandOutput(result, "Read selected GitHub account"))
        return (Array.isArray(parsed) ? parsed.flat() : parsed) as T
      },
    }
  }
}

export const githubIdentities = new GithubIdentityResolver()

/** A pretool hook cannot inject credentials into its parent shell. Verify bare gh as it will run. */
export async function verifyDirectGithubAccount(
  account: GithubAccount,
  options: IdentityOptions,
  run: IdentityRunner = runIdentityCommand
): Promise<void> {
  const env: IdentityEnvironment = { ...(options.env ?? process.env), GH_PROMPT_DISABLED: "1" }
  delete env.GH_DEBUG
  delete env.DEBUG
  await acquireGhSlot({ identityProbe: true, signal: options.signal })
  const result = await run(["gh", "api", "--hostname", account.host, "user", "--jq", ".login"], {
    cwd: options.cwd,
    env,
    signal: options.signal,
  })
  if (
    result.exitCode !== 0 ||
    result.aborted ||
    result.timedOut ||
    result.stdout.trim().toLowerCase() !== account.login.toLowerCase()
  )
    throw new Error(
      `Plain gh is not verified as ${account.host}/${account.login} for ${account.email}. Retry this command as swiz gh with the same arguments; it selects the matching account automatically.`
    )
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

export async function githubIdentityCacheKey(args: string[], cwd: string): Promise<string> {
  const account = await githubIdentities.resolve(args, { cwd, signal: AbortSignal.timeout(4_000) })
  return JSON.stringify([account.host, account.login, account.email])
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

/** Respect Git's lock protocol and publish both helper entries together, including on cancellation. */
async function replaceCredentialHelper(
  options: IdentityOptions,
  run: IdentityRunner,
  key: string,
  helper: string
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
    for (const args of [
      ["--replace-all", key, ""],
      ["--add", key, helper],
    ]) {
      identityCommandOutput(
        await run(["git", "config", "--file", temporary, ...args], {
          cwd: options.cwd,
          env: options.env ?? process.env,
          signal: options.signal,
        }),
        "Configure repository host credential helper"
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

/** Host-specific helper reselects by email on every Git invocation, including linked worktrees. */
export async function configureGithubCredentialHelper(
  account: GithubAccount,
  options: IdentityOptions,
  run: IdentityRunner = runIdentityCommand
): Promise<boolean> {
  const entry = fileURLToPath(new URL("./github-credential.ts", import.meta.url))
  const helper = `!${quotePosixShellArg(process.execPath)} ${quotePosixShellArg(entry)}`
  const key = `credential.https://${account.host}.helper`
  const command = (args: string[]) =>
    run(["git", ...(options.gitArgs ?? []), "config", ...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      signal: options.signal,
    })
  const existing = await command(["--local", "--get-all", key])
  if (existing.exitCode === 0 && existing.stdout.trim() === helper) return false
  if (![0, 1].includes(existing.exitCode ?? -1))
    identityCommandOutput(existing, "Read repository credential helper")
  await replaceCredentialHelper(options, run, key, helper)
  return true
}
