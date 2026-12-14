// ─── Shared Git & GitHub CLI helpers ─────────────────────────────────────────
//
// Stable entry point for git/gh utilities used by both the core application
// layer (src/) and the hook layer (hooks/). Extracted from hooks/hook-utils.ts
// to remove the src-to-hooks coupling (issue #85).

import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { resolveSpawnCwd } from "./cwd.ts"
import { isGithubReadQuery, isReadOnlyGhApiArgs } from "./gh-api-flags.ts"
import { abortGhCall, recordGhIncident } from "./gh-call-window.ts"
import { currentEnv } from "./gh-rate-limit"
import { acquireGhSlot, observeGhApiIncludeOutput } from "./gh-rate-limit.ts"
import { readGhResult } from "./gh-response.ts"
import { type GitRunOptions, getGitClient } from "./git/client.ts"
import {
  configuredGithubHost,
  githubEnvironment,
  githubIdentityCacheKey,
  githubRemoteHost,
  isGithubCloudHost,
} from "./github-identity.ts"
import {
  GithubConnectionError,
  GithubTimeoutError,
  isGithubLookupUnavailable,
  noteGithubIncident,
} from "./github-incident.ts"
import { daemonNetworkError, transportNetworkError } from "./github-network.ts"
import { swizGhCacheDir } from "./temp-paths.ts"

export const GIT_DIR_NAME = ".git"
export const GIT_INDEX_LOCK = "index.lock"

// Capture the real Bun.spawn at module-load time. Some tests
// (issue-store.test.ts et al.) monkey-patch the global `Bun.spawn` inside a
// test-local mutex to simulate subprocess failures. Git itself is isolated
// behind `GitClient`; gh keeps this real spawn binding until it has the same
// client abstraction.
const spawnOriginal = Bun.spawn.bind(Bun)

/** Join a path under `<repoRoot>/.git/...`. */
export function joinGitPath(repoRoot: string, ...segments: string[]): string {
  return join(repoRoot, GIT_DIR_NAME, ...segments)
}

/**
 * Simultaneous git query processes. Hooks fan out dozens of queries per
 * dispatch; unbounded, a burst from several agent sessions exhausts process
 * slots. Waiting for a slot is asynchronous, so the cap never blocks the event
 * loop.
 */
export const MAX_CONCURRENT_GIT_QUERIES = 8
/** A query that outlives this gives its slot back so a hung git cannot starve the rest. */
const GIT_QUERY_SLOT_TIMEOUT_MS = 30_000

let activeGitQueries = 0
const gitQueryWaiters: Array<() => void> = []

async function acquireGitQuerySlot(): Promise<void> {
  if (activeGitQueries < MAX_CONCURRENT_GIT_QUERIES) {
    activeGitQueries += 1
    return
  }
  await new Promise<void>((resolve) => gitQueryWaiters.push(resolve))
}

function releaseGitQuerySlot(): void {
  const next = gitQueryWaiters.shift()
  // Hand the slot straight to the next waiter; only an idle slot is returned to the pool.
  if (next) next()
  else activeGitQueries -= 1
}

/**
 * Run one git query without blocking the event loop.
 *
 * These helpers used to spawn git synchronously behind an `async` signature. In
 * the daemon that froze the only JavaScript thread for the whole run of every
 * git process: no other dispatch could progress and no timeout timer could
 * fire. A query that fails to start or outlives the slot timeout throws.
 */
async function runGitQuery(
  args: string[],
  options: GitRunOptions
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  await acquireGitQuerySlot()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`git ${args[0] ?? ""} exceeded ${GIT_QUERY_SLOT_TIMEOUT_MS}ms`)),
        GIT_QUERY_SLOT_TIMEOUT_MS
      )
      timer.unref?.()
    })
    const running = getGitClient().run(args, options)
    // If the timeout wins, a later failure of the abandoned run must not go unhandled.
    running.catch(() => {})
    return await Promise.race([running, timedOut])
  } finally {
    clearTimeout(timer)
    releaseGitQuerySlot()
  }
}

/** Run a git command and return trimmed stdout. Returns "" on failure. */
export async function git(args: string[], cwd: string): Promise<string> {
  try {
    const proc = await runGitQuery(args, { cwd })
    return proc.exitCode === 0 ? proc.stdout.trim() : ""
  } catch {
    return ""
  }
}

export interface GitAttempt {
  /** True when git executed and answered the question, even if the answer was "unset". */
  ran: boolean
  stdout: string
  /** Git diagnostics, or the error message if the process could not start. */
  stderr: string
  exitCode: number
}

/**
 * Run a git query while preserving the difference between "git answered, the value is empty"
 * and "git could not run at all".
 *
 * `git()` collapses both into `""`, which makes a spawn failure or an unusable cwd look exactly
 * like unset configuration. Callers that gate on a value being absent need that distinction:
 * reporting a missing identity because git exited 128 blocks work over a condition the user
 * cannot fix. Exit 1 is a genuine "not set" for query subcommands such as `config --get`;
 * anything higher (128 for a bad or non-repository cwd) means the invocation itself failed.
 */
export async function gitAttempt(args: string[], cwd: string): Promise<GitAttempt> {
  try {
    const proc = await runGitQuery(args, { cwd })
    const exitCode = proc.exitCode
    return {
      ran: exitCode === 0 || exitCode === 1,
      stdout: proc.stdout.trim(),
      stderr: proc.stderr.trim(),
      exitCode,
    }
  } catch (error) {
    return {
      ran: false,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      exitCode: -1,
    }
  }
}

function remoteTrackingTarget(upstream: string): { remote: string; branch: string } | null {
  const normalized = upstream.replace(/^refs\/remotes\//, "")
  const separator = normalized.indexOf("/")
  if (separator <= 0 || separator === normalized.length - 1) return null
  return {
    remote: normalized.slice(0, separator),
    branch: normalized.slice(separator + 1),
  }
}

/** Read the authoritative server SHA for the configured remote-tracking branch without fetching. */
export async function getRemoteTrackingHead(cwd: string, upstream?: string): Promise<string> {
  const trackingRef = upstream ?? (await git(["rev-parse", "--abbrev-ref", "@{upstream}"], cwd))
  const target = remoteTrackingTarget(trackingRef)
  if (!target) return ""
  const output = await git(
    ["ls-remote", "--heads", target.remote, `refs/heads/${target.branch}`],
    cwd
  )
  return output.split(/\s+/)[0] ?? ""
}

async function reconcileAheadWithRemote(
  cwd: string,
  upstream: string,
  localAhead: number
): Promise<number> {
  if (localAhead <= 0) return localAhead
  const [localHead, remoteHead] = await Promise.all([
    git(["rev-parse", "HEAD"], cwd),
    getRemoteTrackingHead(cwd, upstream),
  ])
  return localHead && remoteHead === localHead ? 0 : localAhead
}

/** Count commits absent from the server, tolerating a sandbox-stale local tracking ref. */
export async function getUnpushedCommitCount(cwd: string): Promise<number> {
  const upstream = await git(["rev-parse", "--abbrev-ref", "@{upstream}"], cwd)
  if (!upstream) return 0
  const localAhead = parseInt(await git(["rev-list", "--count", "@{upstream}..HEAD"], cwd), 10)
  if (Number.isNaN(localAhead)) return 0
  return await reconcileAheadWithRemote(cwd, upstream, localAhead)
}

// ─── gh helpers ───────────────────────────────────────────────────────────────

const GH_API_CACHE_DURATION: string = process.env.GH_API_CACHE_DURATION || "20s"
const GH_FALLBACK_CACHE_TTL_MS = Number(process.env.GH_FALLBACK_CACHE_TTL_MS) || 300_000

export { isReadOnlyGhApiArgs }

/**
 * Inject `--cache <duration>` into a `gh api` arg list if it's a read-only GET
 * and the caller hasn't already specified `--cache`.
 */
export function withApiCache(args: string[]): string[] {
  if (!isReadOnlyGhApiArgs(args)) return args
  if (args.some((arg) => arg === "--cache" || arg.startsWith("--cache="))) return args
  return ["api", "--cache", GH_API_CACHE_DURATION, ...args.slice(1)]
}

export function withApiInclude(args: string[]): string[] {
  if (args[0] !== "api") return args
  if (args.includes("--include") || args.includes("-i")) return args
  return ["api", "--include", ...args.slice(1)]
}

/** Run a gh CLI command and return trimmed stdout. Returns "" on failure or timeout (3s).
 *  Read-only `gh api` calls automatically use `--cache` for built-in HTTP caching. */
export async function gh(args: string[], cwd: string): Promise<string> {
  await acquireGhSlot()
  const effectiveCwd = resolveSpawnCwd(cwd)
  const cachedArgs = args[0] === "api" ? withApiCache(args) : args
  const effectiveArgs = cachedArgs[0] === "api" ? withApiInclude(cachedArgs) : cachedArgs

  try {
    const proc = spawnOriginal(["gh", ...effectiveArgs], {
      cwd: effectiveCwd,
      stdout: "pipe",
      stderr: "pipe",
      env: await githubEnvironment(effectiveArgs, effectiveCwd, currentEnv()),
    })
    let killed = false
    const killTimer = setTimeout(() => {
      killed = true
      proc.kill()
    }, 3000)
    const { stdout } = await readGhResult(proc, effectiveArgs[0] === "api").finally(() =>
      clearTimeout(killTimer)
    )
    if (killed) {
      noteGithubIncident(new GithubTimeoutError("The GitHub CLI request timed out."))
      if (recordGhIncident("GitHub request timeout", false)) abortGhCall()
    }
    if (!killed && proc.exitCode === 0) {
      const output = effectiveArgs[0] === "api" ? observeGhApiIncludeOutput(stdout) : stdout
      return output.trim()
    }
    return ""
  } catch (error) {
    if (isGithubLookupUnavailable(error)) throw error
    return ""
  }
}

/** Run a gh CLI command and parse JSON output. Returns null on failure or invalid JSON. */
export async function ghJson<T>(args: string[], cwd: string): Promise<T | null> {
  const output = await gh(args, cwd)
  if (!output) return null
  try {
    return JSON.parse(output) as T
  } catch {
    return null
  }
}

import { getDaemonPort } from "./commands/daemon/daemon-admin.ts"

const DAEMON_PORT = getDaemonPort()
const DAEMON_GH_TIMEOUT_MS = 3_000

interface GhFallbackCacheEntry {
  expiresAt: number
  value: unknown
}

export interface GhQueryOptions {
  ttlMs?: number
}

function ensureGhFallbackCacheDir(): void {
  try {
    mkdirSync(swizGhCacheDir(), { recursive: true })
  } catch {
    // Best-effort cache directory creation.
  }
}

async function ghFallbackCachePath(args: string[], cwd: string): Promise<string> {
  const identity = await githubIdentityCacheKey(args, cwd)
  const key = Bun.hash(
    `${getCanonicalPathHash(cwd)}\x00${identity}\x00${args.join("\x00")}`
  ).toString(16)
  return join(swizGhCacheDir(), `${key}.json`)
}

async function readGhFallbackCache<T>(
  args: string[],
  cwd: string,
  includeStale = false
): Promise<{ value: T; stale: boolean } | null> {
  try {
    const parsed = (await Bun.file(
      await ghFallbackCachePath(args, cwd)
    ).json()) as GhFallbackCacheEntry
    if (typeof parsed !== "object" || parsed === null) return null
    const expiresAt = Number((parsed as { expiresAt?: unknown }).expiresAt)
    if (!Number.isFinite(expiresAt)) return null
    if (expiresAt > Date.now()) return { value: parsed.value as T, stale: false }
    if (includeStale) return { value: parsed.value as T, stale: true }
    return null
  } catch {
    return null
  }
}

async function writeGhFallbackCache(
  args: string[],
  cwd: string,
  ttlMs: number,
  value: unknown
): Promise<void> {
  try {
    ensureGhFallbackCacheDir()
    const payload: GhFallbackCacheEntry = {
      expiresAt: Date.now() + Math.max(0, ttlMs),
      value,
    }
    await Bun.write(await ghFallbackCachePath(args, cwd), JSON.stringify(payload))
  } catch {
    // Best-effort file cache.
  }
}

/**
 * Try to resolve a gh JSON query via the daemon cache.
 * Falls back to direct ghJson when the daemon is unavailable.
 */
async function ghDirectWithFallbackCache<T>(
  args: string[],
  cwd: string,
  ttlMs: number
): Promise<T | null> {
  const direct = await ghJson<T>(args, cwd)
  if (direct !== null) {
    await writeGhFallbackCache(args, cwd, ttlMs, direct)
    return direct
  }
  return (await readGhFallbackCache<T>(args, cwd, true))?.value ?? null
}

function shouldBypassDaemon(): boolean {
  const ghPath = Bun.which("gh") ?? ""
  const mockedGhBinary = ghPath.startsWith(tmpdir()) || ghPath.includes("swiz-test")
  return (
    process.env.SWIZ_NO_DAEMON === "1" ||
    ["GIT_COMMITTER_EMAIL", "GIT_CONFIG_COUNT", "GH_HOST", "GH_REPO"].some(
      (name) => process.env[name] !== undefined
    ) ||
    process.env.BUN_TEST === "1" ||
    process.env.GH_MOCK_ISSUES !== undefined ||
    process.env.GH_MOCK_PRS !== undefined ||
    process.env.GH_MOCK_USER !== undefined ||
    mockedGhBinary
  )
}

function assertDaemonGithubAvailable(response: Response): void {
  const networkError = daemonNetworkError(response)
  if (networkError) throw networkError
  if (response.status === 429) abortGhCall()
  if (response.status === 503 && response.headers.get("X-Swiz-Github-Incident") === "1") {
    const error = new GithubConnectionError("GitHub verification is unavailable.")
    noteGithubIncident(error)
    throw error
  }
}

export async function ghJsonViaDaemon<T>(
  args: string[],
  cwd: string,
  options: GhQueryOptions = {}
): Promise<T | null> {
  // Choose an uncached execution before dispatch. Never replay writes after
  // a daemon timeout or satisfy them with the result of an earlier request.
  if (!isGithubReadQuery(args)) return ghJson<T>(args, cwd)
  const ttlMs = options.ttlMs ?? GH_FALLBACK_CACHE_TTL_MS
  if (shouldBypassDaemon()) return await ghDirectWithFallbackCache<T>(args, cwd, ttlMs)

  try {
    const resp = await fetch(`http://127.0.0.1:${DAEMON_PORT}/gh-query`, {
      method: "POST",
      body: JSON.stringify({ args, cwd, ttlMs }),
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(DAEMON_GH_TIMEOUT_MS),
    })
    assertDaemonGithubAvailable(resp)
    if (resp.ok) {
      const data = (await resp.json()) as { hit: boolean; value: T | null }
      if (data.value !== null) await writeGhFallbackCache(args, cwd, ttlMs, data.value)
      return data.value
    }
  } catch (error) {
    if (isGithubLookupUnavailable(error)) throw error
    const networkError = transportNetworkError(error)
    if (networkError) throw networkError
  }
  return ghDirectWithFallbackCache<T>(args, cwd, ttlMs)
}

/** Find the first open PR for a branch and return the requested JSON fields. */
export async function getOpenPrForBranch<T>(
  branch: string,
  cwd: string,
  jsonFields: string
): Promise<T | null> {
  if (!branch) return null
  const prs = await ghJson<T[]>(
    ["pr", "list", "--head", branch, "--state", "open", "--json", jsonFields],
    cwd
  )
  return prs?.[0] ?? null
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  return (await git(["rev-parse", "--git-dir"], cwd)) !== ""
}

/** Return the age of the current HEAD commit, or null when HEAD is unavailable. */
export async function getHeadCommitAgeMs(cwd: string, nowMs = Date.now()): Promise<number | null> {
  const timestampSeconds = Number(await git(["log", "-1", "--format=%ct"], cwd))
  if (!Number.isFinite(timestampSeconds) || timestampSeconds <= 0) return null
  return Math.max(0, nowMs - timestampSeconds * 1000)
}

export function isGithubRepoSlug(slug: string): boolean {
  return /^[\w.-]+\/[\w.-]+$/.test(slug) && !slug.split("/").some((s) => s === "." || s === "..")
}

function githubRemoteCandidate(url: string): RemoteInfo | null {
  const remote = parseRemoteUrl(url)
  if (!remote || url.startsWith("http:") || !isGithubRepoSlug(remote.slug)) return null
  if (!/^[a-z0-9.-]+$/i.test(remote.host)) return null
  return { host: remote.host.toLowerCase(), slug: remote.slug }
}

/** Pure parser for known cloud hosts. Checkout discovery also consults SSH and gh configuration. */
export function slugFromRemoteUrl(url: string): string | null {
  const remote = githubRemoteCandidate(url)
  return remote && isGithubCloudHost(remote.host) ? remote.slug : null
}

async function githubRemote(url: string, cwd: string): Promise<RemoteInfo | null> {
  const remote = githubRemoteCandidate(url)
  if (!remote) return null
  try {
    const host = await githubRemoteHost(url, { cwd })
    return host ? { host, slug: remote.slug } : null
  } catch {
    // Unsupported remote formats do not make a local checkout a GitHub repo.
    return null
  }
}

/** The dispatch capability owns the short-lived cache. A fresh probe must see remote changes. */
export async function getRepoSlug(cwd: string): Promise<string | null> {
  const url = await git(["remote", "get-url", "origin"], cwd)
  return (await githubRemote(url, cwd))?.slug ?? null
}

export async function isGitHubRemote(cwd: string): Promise<boolean> {
  return (await getRepoSlug(cwd)) !== null
}

/** Get the owner/repo slug from the "upstream" remote, if configured. */
export async function getUpstreamSlug(cwd: string): Promise<string | null> {
  const url = await git(["remote", "get-url", "upstream"], cwd)
  return (await githubRemote(url, cwd))?.slug ?? null
}

/**
 * Fork workflow topology detection.
 *
 * Detection strategies (in order):
 *   1. Git remote: an "upstream" remote is configured with both origin and upstream slugs
 *   2. GitHub API: origin repo's `fork` flag is true and `parent.full_name` is available
 *
 * When detected via API but no upstream remote exists, `hasUpstreamRemote` is false —
 * callers should advise `git remote add upstream`.
 */
export interface ForkTopology {
  /** The origin remote slug (your fork), e.g. "youruser/repo" */
  originSlug: string
  /** The upstream remote slug (canonical repo), e.g. "org/repo" */
  upstreamSlug: string
  /** True when the "upstream" git remote is already configured. */
  hasUpstreamRemote: boolean
}

export async function detectForkTopology(cwd: string): Promise<ForkTopology | null> {
  const originUrl = await git(["remote", "get-url", "origin"], cwd)
  const origin = await githubRemote(originUrl, cwd)
  if (!origin) return null
  const originSlug = origin.slug

  // Strategy 1: check for an "upstream" git remote
  const upstreamUrl = await git(["remote", "get-url", "upstream"], cwd)
  if (upstreamUrl) {
    const upstream = await githubRemote(upstreamUrl, cwd)
    if (!upstream || upstream.host !== origin.host) return null
    return { originSlug, upstreamSlug: upstream.slug, hasUpstreamRemote: true }
  }

  // Strategy 2: query GitHub API to check if origin is a fork
  return detectUpstreamFromGithub(origin, cwd)
}

async function detectUpstreamFromGithub(
  origin: RemoteInfo,
  cwd: string
): Promise<ForkTopology | null> {
  const originSlug = origin.slug
  const args = ["api", "--hostname", origin.host, `repos/${originSlug}`]
  try {
    await acquireGhSlot()
    const proc = spawnOriginal(
      ["gh", ...args, "--include", "--jq", "{fork,parent:.parent.full_name}"],
      {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        env: await githubEnvironment(args, cwd, currentEnv()),
      }
    )
    const { stdout: output } = await readGhResult(proc, true)
    if (proc.exitCode === 0 && output.trim()) {
      const body = observeGhApiIncludeOutput(output).trim()
      const info = JSON.parse(body) as { fork: boolean; parent: string | null }
      if (info.fork && info.parent) {
        return { originSlug, upstreamSlug: info.parent, hasUpstreamRemote: false }
      }
    }
  } catch (error) {
    if (isGithubLookupUnavailable(error)) throw error
    // gh unavailable or API error — skip gracefully
  }

  return null
}

/** Build fork-aware git push command guidance. */
export function forkPushCmd(branch: string, fork: ForkTopology | null): string {
  if (fork) return `git push origin ${branch}  # pushes to your fork (${fork.originSlug})`
  return `git push origin ${branch}`
}

/** Build fork-aware PR creation guidance. */
export function forkPrCreateCmd(defaultBranch: string, fork: ForkTopology | null): string {
  if (fork) return `gh pr create --repo ${fork.upstreamSlug} --base ${defaultBranch}`
  return `gh pr create --base ${defaultBranch}`
}

/** Build fork-aware upstream synchronization guidance. */
export function forkSyncGuidance(defaultBranch: string, fork: ForkTopology | null): string | null {
  if (!fork) return null
  const lines = [
    `Sync your fork with upstream:`,
    `  git fetch upstream`,
    `  git rebase upstream/${defaultBranch}`,
  ]
  if (!fork.hasUpstreamRemote) {
    lines.unshift(`Set up the upstream remote first:`)
    lines.splice(1, 0, `  git remote add upstream https://github.com/${fork.upstreamSlug}.git`)
  }
  return lines.join("\n")
}

/** Resolve the remote ref used to compare with a canonical branch. */
export function forkRemoteRef(branch: string, fork: ForkTopology | null): string {
  if (fork?.hasUpstreamRemote) return `upstream/${branch}`
  return `origin/${branch}`
}

export interface RemoteInfo {
  host: string
  slug: string // "owner/repo"
}

/**
 * Parse a git remote URL into {host, slug} for HTTPS, SSH colon, SSH slash,
 * and git+ssh:// formats. Returns null if the URL cannot be recognised.
 *
 * Handled formats:
 *   https://host/owner/repo[.git][/]
 *   [git+]ssh://[user@]host/owner/repo[.git]
 *   [user@]host:owner/repo[.git]     (SSH colon / SCP-like notation)
 */
const REMOTE_URL_PATTERNS: RegExp[] = [
  // HTTPS: https://host/owner/repo[.git][/]
  /^https?:\/\/([^/:]+)\/([^/\s]+\/[^/\s]+?)(?:\.git)?(?:\/)?$/,
  // SSH slash notation: [git+]ssh://[user@]host/owner/repo[.git]
  /^(?:git\+)?ssh:\/\/(?:[^@/]+@)?([^/]+)\/([^/\s]+\/[^/\s]+?)(?:\.git)?$/,
  // SSH colon notation: [user@]host:owner/repo[.git]
  /^(?:[^@\s:]+@)?([^:/\s]+):([^/\s]+\/[^/\s]+?)(?:\.git)?$/,
]

export function parseRemoteUrl(url: string): RemoteInfo | null {
  if (!url) return null
  for (const pattern of REMOTE_URL_PATTERNS) {
    const m = url.match(pattern)
    if (m?.[1] && m?.[2]) return { host: m[1], slug: m[2] }
  }
  return null
}

/**
 * Returns true when host is github.com or a GitHub Enterprise Server instance
 * registered in the gh CLI config (~/.config/gh/hosts.yml).
 */
export async function isGitHubHost(host: string): Promise<boolean> {
  return configuredGithubHost(host.toLowerCase())
}

export function hasGhCli(): boolean {
  return !!Bun.which("gh")
}

// ─── Path hashing ────────────────────────────────────────────────────────────

/**
 * Generate a canonical hash for a filesystem path.
 * Uses realpathSync() to dereference symlinks, ensuring equivalent repos
 * (accessed via symlink or real path) generate identical hashes.
 * Returns the full untruncated hash to avoid collision vulnerabilities.
 */
export function getCanonicalPathHash(cwd: string): string {
  let realPath: string
  try {
    realPath = realpathSync(cwd)
  } catch {
    realPath = cwd
  }
  return Bun.hash(realPath).toString(16)
}

// ─── Git worktree / path resolution ─────────────────────────────────────────

/** Walk up synchronously and return the nearest Git worktree root. */
export function findGitWorkTree(cwd: string): string | null {
  let dir = resolve(cwd)
  while (true) {
    if (existsSync(joinGitPath(dir))) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * Walk up from `cwd` to find the `.git` directory (or file for worktrees).
 * Returns `{ gitDir, workTree }` or `null` if not inside a git repo.
 */
export async function resolveGitPaths(
  cwd: string
): Promise<{ gitDir: string; workTree: string } | null> {
  let dir = cwd
  while (true) {
    const candidate = joinGitPath(dir)
    if (existsSync(candidate)) {
      try {
        const st = statSync(candidate)
        if (st.isDirectory()) return { gitDir: candidate, workTree: dir }
        const content = (await Bun.file(candidate).text()).trim()
        if (content.startsWith("gitdir: ")) {
          return { gitDir: content.slice("gitdir: ".length).trim(), workTree: dir }
        }
      } catch {
        /* fall through */
      }
    }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

// ─── Local git exclude management ────────────────────────────────────────────

/**
 * Ensure that `entry` appears in the repo-local `.git/info/exclude` file for
 * the repository containing `cwd`. Idempotent — does not add duplicates.
 *
 * This is the correct mechanism for local-only excludes that should not be
 * committed or shared via `.gitignore`. Silently no-ops when `cwd` is not
 * inside a git repository or any I/O operation fails.
 */
export async function ensureGitExclude(cwd: string, entry: string): Promise<void> {
  try {
    const paths = await resolveGitPaths(cwd)
    if (!paths) return
    const infoDir = join(paths.gitDir, "info")
    const excludePath = join(infoDir, "exclude")
    mkdirSync(infoDir, { recursive: true })
    let existing = ""
    try {
      const file = Bun.file(excludePath)
      if (await file.exists()) {
        existing = await file.text()
      }
    } catch {
      // File does not exist yet or cannot be read — start with empty string
    }
    const lines = existing.split("\n")
    if (lines.some((l) => l.trim() === entry.trim())) return
    const appended = existing.endsWith("\n") || existing === "" ? existing : `${existing}\n`
    await Bun.write(excludePath, `${appended}${entry}\n`)
  } catch {
    // Non-fatal: silently ignore all failures
  }
}

// ─── Git status data layer ────────────────────────────────────────────────────

/** Raw git branch + working-tree counts, without any ANSI formatting. */
export interface GitBranchStatus {
  branch: string
  ahead: number
  behind: number
  staged: number
  unstaged: number
  untracked: number
  conflicts: number
  stash: number
  /** Non-zero only when `git status --porcelain=2` is unavailable (fallback). */
  changedFallback: number
  /** Remote tracking branch name, or null when no upstream is configured. */
  upstream: string | null
  /** True when upstream is set but the remote branch no longer exists (gone). */
  upstreamGone: boolean
}

/**
 * Return branch name and working-tree counts for `cwd`, or `null` if `cwd`
 * is not inside a git repository or no branch can be determined.
 */
function readBranchFromHead(headContent: string): string {
  const head = headContent.trim()
  if (head.startsWith("ref: refs/heads/")) return head.slice("ref: refs/heads/".length)
  if (/^[a-f0-9]{7,40}$/i.test(head)) return `detached@${head.slice(0, 7)}`
  return ""
}

interface StatusCounts {
  ahead: number
  behind: number
  staged: number
  unstaged: number
  untracked: number
  conflicts: number
  upstream: string | null
  upstreamAbSeen: boolean
}

function parseBranchAbLine(line: string, counts: StatusCounts): void {
  const match = line.match(/\+(\d+)\s+-(\d+)/)
  if (match) {
    counts.ahead = Number(match[1] ?? "0")
    counts.behind = Number(match[2] ?? "0")
    counts.upstreamAbSeen = true
  }
}

function parseChangedEntry(line: string, counts: StatusCounts): void {
  const xy = line.split(" ")[1] ?? ".."
  if (xy[0] && xy[0] !== ".") counts.staged++
  if (xy[1] && xy[1] !== ".") counts.unstaged++
}

function parseStatusV2Lines(out: string): StatusCounts {
  const counts: StatusCounts = {
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicts: 0,
    upstream: null,
    upstreamAbSeen: false,
  }
  for (const line of out ? out.split("\n") : []) {
    if (line.startsWith("# branch.ab ")) parseBranchAbLine(line, counts)
    else if (line.startsWith("# branch.upstream "))
      counts.upstream = line.slice("# branch.upstream ".length).trim()
    else if (line.startsWith("1 ") || line.startsWith("2 ")) parseChangedEntry(line, counts)
    else if (line.startsWith("u ")) counts.conflicts++
    else if (line.startsWith("? ")) counts.untracked++
  }
  return counts
}

async function gitQueryLines(args: string[], workTree: string): Promise<string> {
  try {
    const proc = await runGitQuery(args, { cwd: workTree, stderr: "ignore" })
    if (proc.exitCode !== 0) return ""
    return proc.stdout.trim()
  } catch {
    return ""
  }
}

export async function getGitBranchStatus(cwd: string): Promise<GitBranchStatus | null> {
  const gitPaths = await resolveGitPaths(cwd)
  if (!gitPaths) return null

  let branch = ""
  try {
    branch = readBranchFromHead(await Bun.file(`${gitPaths.gitDir}/HEAD`).text())
  } catch {
    /* no branch */
  }
  if (!branch) return null

  const statusOut = await gitQueryLines(
    ["--no-optional-locks", "status", "--porcelain=2", "--branch"],
    gitPaths.workTree
  )
  let changedFallback = 0
  let counts: StatusCounts

  if (statusOut) {
    counts = parseStatusV2Lines(statusOut)
  } else {
    counts = {
      ahead: 0,
      behind: 0,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicts: 0,
      upstream: null,
      upstreamAbSeen: false,
    }
    const fallbackOut = await gitQueryLines(
      ["--no-optional-locks", "status", "--porcelain"],
      gitPaths.workTree
    )
    changedFallback = fallbackOut ? fallbackOut.split("\n").length : 0
  }

  const stashOut = await gitQueryLines(["stash", "list", "--format=%gd"], gitPaths.workTree)
  const stash = stashOut ? stashOut.split("\n").length : 0
  const { upstreamAbSeen, upstream, ...restCounts } = counts
  const ahead = upstream
    ? await reconcileAheadWithRemote(gitPaths.workTree, upstream, restCounts.ahead)
    : restCounts.ahead

  return {
    branch,
    ...restCounts,
    ahead,
    stash,
    changedFallback,
    upstream,
    upstreamGone: upstream !== null && !upstreamAbSeen,
  }
}

// ─── Branch-policy classification helpers ────────────────────────────────────

/**
 * Matches files that are docs, config, or tooling — not production source code.
 * Used by push-gate scripts to distinguish docs-only commits from code changes.
 */
export const DOCS_CONFIG_RE =
  /\.(md|txt|json|ya?ml|toml)$|\.config\.[jt]s$|\.env\.example$|LICENSE|^\.github\/|^\.husky\//

/** Returns true when a file path matches the docs/config classification. */
export function isDocsOrConfig(filePath: string): boolean {
  return DOCS_CONFIG_RE.test(filePath)
}

/**
 * Extracts the conventional-commit type prefix from a commit message.
 * Returns the type string (e.g. "feat", "fix") or null if the message
 * does not follow the conventional-commit format.
 */
export function parseCommitType(message: string): string | null {
  const match = message.match(/^(\w+)(\(.+?\))?[!]?:/)
  return match?.[1] ?? null
}

// ─── Branch utilities ────────────────────────────────────────────────────────

/** True if branch matches the configured default branch. */
export function isDefaultBranch(
  branch: string,
  defaultBranches: string | readonly string[] = ["main", "master"]
): boolean {
  const candidates = Array.isArray(defaultBranches) ? defaultBranches : [defaultBranches]
  return candidates.includes(branch)
}

// ─── Issue helpers ───────────────────────────────────────────────────────────

/**
 * Fetch the state of a GitHub issue. Returns "OPEN", "CLOSED", or null on failure.
 */
export async function issueState(
  issueNumber: number | string,
  cwd: string
): Promise<"OPEN" | "CLOSED" | null> {
  const raw = await gh(
    ["issue", "view", String(issueNumber), "--json", "state", "--jq", ".state"],
    cwd
  )
  if (raw === "OPEN" || raw === "CLOSED") return raw
  return null
}
