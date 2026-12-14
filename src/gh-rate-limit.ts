/**
 * GitHub API rate-limit budget tracker.
 *
 * GitHub is the authority for the per-token budget. We keep an in-memory view
 * fresh from `X-RateLimit-*` headers observed on the real `gh api --include`
 * calls Swiz already makes. Cold starts fetch `/rate_limit` once so we use real
 * per-token budget data before falling back.
 */

import { abortGhCall, assertGhCallAvailable, GhCallLimitReached } from "./gh-call-window.ts"
import { parseGhApiIncludeOutput, parseRetryAfter, readGhResult } from "./gh-response.ts"

export { type ParsedGhApiIncludeOutput, parseGhApiIncludeOutput } from "./gh-response.ts"

import { githubEnvironment } from "./github-identity.ts"
import { GithubNetworkError } from "./github-network.ts"

const DEFAULT_LIMIT = 5000
const DEFAULT_RESET_WINDOW_MS = 60 * 60 * 1000
const GH_RATE_LIMIT_ENDPOINT = "rate_limit"
const GH_RATE_LIMIT_JQ_QUERY = ".resources.core"

interface RateLimitBudget {
  limit: number
  remaining: number
  resetAt: number
  updatedAt: number
}

interface ParsedRateLimitHeaders {
  limit: number | null
  remaining: number | null
  resetAt: number | null
  retryAfterUntil: number | null
}

let budget: RateLimitBudget | null = null
let retryAfterUntil = 0
let bootstrapInProgress: Promise<void> | null = null

export function currentEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  )
}

function parseInteger(value: string | undefined): number | null {
  if (!value) return null
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : null
}

function setFallbackBudget(now = Date.now()): void {
  budget = {
    limit: DEFAULT_LIMIT,
    remaining: DEFAULT_LIMIT,
    resetAt: now + DEFAULT_RESET_WINDOW_MS,
    updatedAt: now,
  }
}

async function bootstrapBudget(): Promise<void> {
  let verified = false
  try {
    assertGhCallAvailable()
    const env = await githubEnvironment(
      ["api", GH_RATE_LIMIT_ENDPOINT],
      process.cwd(),
      currentEnv()
    )
    verified = true
    const proc = Bun.spawn(
      ["gh", "api", "--include", GH_RATE_LIMIT_ENDPOINT, "--jq", GH_RATE_LIMIT_JQ_QUERY],
      {
        stdout: "pipe",
        stderr: "pipe",
        env,
      }
    )
    const { stdout } = await readGhResult(proc, true)
    if (proc.exitCode !== 0) {
      return
    }
    observeGhApiIncludeOutput(stdout)
    if (!budget) {
      setFallbackBudget()
    }
  } catch (error) {
    // The quota endpoint itself is optional. Retrying a refused identity
    // check as part of the underlying operation is not.
    if (error instanceof GhCallLimitReached || (!verified && error instanceof GithubNetworkError))
      throw error
    return
  }
}

function parseRateLimitHeaders(
  headers: Record<string, string>,
  now: number
): ParsedRateLimitHeaders {
  const resetSeconds = parseInteger(headers["x-ratelimit-reset"])
  return {
    limit: parseInteger(headers["x-ratelimit-limit"]),
    remaining: parseInteger(headers["x-ratelimit-remaining"]),
    resetAt: resetSeconds === null ? null : resetSeconds * 1000,
    retryAfterUntil: parseRetryAfter(headers["retry-after"], now),
  }
}

function hasBudgetHeaders(parsed: ParsedRateLimitHeaders): boolean {
  return parsed.limit !== null || parsed.remaining !== null || parsed.resetAt !== null
}

function applyRetryAfter(nextRetryAfterUntil: number | null): void {
  if (nextRetryAfterUntil === null) return
  retryAfterUntil = Math.max(retryAfterUntil, nextRetryAfterUntil)
}

function nextBudgetFromHeaders(parsed: ParsedRateLimitHeaders, now: number): RateLimitBudget {
  const nextLimit = Math.max(1, parsed.limit ?? budget?.limit ?? DEFAULT_LIMIT)
  const nextRemaining = Math.max(0, parsed.remaining ?? budget?.remaining ?? nextLimit)
  return {
    limit: nextLimit,
    remaining: Math.min(nextLimit, nextRemaining),
    resetAt: parsed.resetAt ?? budget?.resetAt ?? now + DEFAULT_RESET_WINDOW_MS,
    updatedAt: now,
  }
}

function applyHeaders(headers: Record<string, string>, now = Date.now()): void {
  const parsed = parseRateLimitHeaders(headers, now)
  applyRetryAfter(parsed.retryAfterUntil)
  if (!hasBudgetHeaders(parsed)) return
  budget = nextBudgetFromHeaders(parsed, now)
}

export function observeGhRateLimitHeaders(headers: Record<string, string>): void {
  const normalized: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    normalized[name.toLowerCase()] = value
  }
  applyHeaders(normalized)
}

export function observeGhApiIncludeOutput(output: string): string {
  const parsed = parseGhApiIncludeOutput(output)
  applyHeaders(parsed.headers)
  return parsed.body
}

async function ensureBudget(now = Date.now()): Promise<void> {
  if (budget && budget.resetAt > now) {
    return
  }

  if (!bootstrapInProgress) {
    bootstrapInProgress = bootstrapBudget().finally(() => {
      bootstrapInProgress = null
    })
  }
  await bootstrapInProgress

  if (!budget) {
    setFallbackBudget(now)
  }
}

function consumeBudgetSlot(): void {
  const now = Date.now()
  if (!budget) setFallbackBudget(now)
  if (!budget) return

  budget = {
    ...budget,
    remaining: Math.max(0, budget.remaining - 1),
    updatedAt: now,
  }
}

/**
 * Acquire a slot before making a GitHub CLI call.
 *
 * Known cooldowns immediately skip GitHub work, including identity probes.
 */
export async function acquireGhSlot(
  options: { skipBootstrap?: boolean; signal?: AbortSignal } = {}
): Promise<void> {
  options.signal?.throwIfAborted()
  assertGhCallAvailable()
  if (!options.skipBootstrap) await ensureBudget()
  const now = Date.now()
  if (!budget || budget.resetAt <= now) setFallbackBudget(now)
  if (retryAfterUntil > now || (budget && budget.remaining <= 0)) abortGhCall()
  consumeBudgetSlot()
}

/** Get current usage stats for diagnostics. */
export async function getGhRateLimitStats(): Promise<{
  used: number
  limit: number
  remaining: number
}> {
  try {
    await ensureBudget()
  } catch (error) {
    if (!(error instanceof GhCallLimitReached)) throw error
  }
  const current = budget ?? {
    limit: DEFAULT_LIMIT,
    remaining: DEFAULT_LIMIT,
    resetAt: Date.now() + DEFAULT_RESET_WINDOW_MS,
    updatedAt: Date.now(),
  }

  return {
    used: Math.max(0, current.limit - current.remaining),
    limit: current.limit,
    remaining: current.remaining,
  }
}

export function resetGhRateLimitStateForTests(): void {
  budget = null
  retryAfterUntil = 0
  bootstrapInProgress = null
}
