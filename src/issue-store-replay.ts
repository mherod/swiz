import { resolveSpawnCwd } from "./cwd.ts"
import { debugLog } from "./debug.ts"
import { GhCallLimitReached } from "./gh-call-window.ts"
import { readGhResult } from "./gh-response.ts"
import { githubEnvironment } from "./github-identity.ts"
import { GithubNetworkError } from "./github-network.ts"
import type { IssueStore, MutationPayload, PendingMutation } from "./issue-store.ts"
import { isGraphQLRateLimited, tryMutationRestFallback } from "./issue-store-rest-fallback.ts"
import type { RepositoryCapability } from "./repository-capability.ts"
import { messageFromUnknownError } from "./utils/hook-json-helpers.ts"

// ─── Replay ─────────────────────────────────────────────────────────────────

/** Maximum attempts before a mutation is discarded. */
const MAX_ATTEMPTS = 5

export interface ReplayResult {
  replayed: number
  failed: number
  discarded: number
  networkFailure?: GithubNetworkError["kind"]
}

interface ReplayBatch {
  cwd: string
  repo: string
  store: IssueStore
  signal?: AbortSignal
  paused: boolean
  result: ReplayResult
}

async function replayMutation(id: number, mutation: MutationPayload, batch: ReplayBatch) {
  try {
    return await executeMutation(mutation, batch.cwd, batch.repo, batch.signal, () =>
      batch.store.updatePendingMutation(id, { type: "close", number: mutation.number })
    )
  } catch (error) {
    if (error instanceof GithubNetworkError) batch.result.networkFailure ??= error.kind
    else if (!(error instanceof GhCallLimitReached)) throw error
    // Stop scheduling work for this pass while other workers finish accounting
    // for requests already in flight. Keep the uncompleted action in order.
    batch.paused = true
    return { ok: false, aborted: true }
  }
}

/**
 * Replay pending mutations for a repo against live GitHub.
 * Runs each queued mutation via `gh`, removes on success, bumps attempt count
 * on failure, and discards after MAX_ATTEMPTS.
 *
 * Call this opportunistically when a live GitHub connection is confirmed.
 */
export async function replayPendingMutations(
  repo: string,
  cwd: string,
  store?: IssueStore,
  concurrency = 5,
  opts?: { signal?: AbortSignal } | AbortSignal
): Promise<ReplayResult> {
  const signal = opts instanceof AbortSignal ? opts : opts?.signal
  const { getIssueStore } = await import("./issue-store.ts")
  const s = store ?? getIssueStore()
  const pending = s.getPendingMutations(repo)
  const result: ReplayResult = { replayed: 0, failed: 0, discarded: 0 }

  if (pending.length === 0 || signal?.aborted) return result

  // 1. Group by issue number to maintain per-issue ordering
  const mutationsByIssue = new Map<number, PendingMutation[]>()
  for (const row of pending) {
    const payload: MutationPayload = JSON.parse(row.mutation)
    const list = mutationsByIssue.get(payload.number) ?? []
    list.push(row)
    mutationsByIssue.set(payload.number, list)
  }

  // 2. Define per-issue worker task
  const batch: ReplayBatch = { repo, cwd, store: s, signal, paused: false, result }
  const issueTasks = Array.from(mutationsByIssue.values()).map((rows) => async () => {
    for (const row of rows) {
      if (batch.paused || signal?.aborted) break

      const mutation: MutationPayload = JSON.parse(row.mutation)

      if (row.attempts >= MAX_ATTEMPTS) {
        s.removeMutation(row.id)
        result.discarded++
        debugLog(
          `[swiz] REPLAY_DISCARDED repo=${repo} issue=#${mutation.number} type=${mutation.type} attempts=${row.attempts}`
        )
        continue
      }

      const outcome = await replayMutation(row.id, mutation, batch)

      if (outcome.aborted || signal?.aborted) {
        // Interrupted by cancellation: leave mutation queued with same attempt count
        break
      }

      if (outcome.ok) {
        s.removeMutation(row.id)
        invalidateLocalCache(s, repo, mutation)
        result.replayed++
      } else {
        s.markAttempted(row.id)
        result.failed++
        // Stop sequential execution for THIS issue on first failure to preserve order
        break
      }
    }
  })

  // 3. Run with concurrency limit
  await runWithLimit(concurrency, issueTasks)

  return result
}

/**
 * After a successful mutation, update the local cache to reflect the change.
 * Removes closed issues and merged PRs so local consumers see consistent state.
 */
function invalidateLocalCache(store: IssueStore, repo: string, mutation: MutationPayload): void {
  switch (mutation.type) {
    case "close":
    case "resolve":
      store.removeIssue(repo, mutation.number)
      break
    case "pr_merge":
      store.removePullRequest(repo, mutation.number)
      break
  }
}

/** Simple concurrency-limited promise pool. */
export async function runWithLimit(
  concurrency: number,
  tasks: (() => Promise<void>)[]
): Promise<void> {
  let nextTaskIndex = 0
  async function worker() {
    while (nextTaskIndex < tasks.length) {
      const task = tasks[nextTaskIndex++]
      if (task) await task()
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, worker)
  await Promise.all(workers)
}

/** Execute a single mutation against live GitHub via gh CLI. Returns true on success. */
async function executeCommentMutation(
  mutation: MutationPayload,
  num: string,
  cwd: string,
  repo: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; aborted?: boolean }> {
  if (!mutation.body) return { ok: true }
  return runGhCommand(
    ["gh", "issue", "comment", num, "--body", mutation.body],
    cwd,
    repo,
    mutation,
    signal
  )
}

async function executeLabelAddMutation(
  mutation: MutationPayload,
  num: string,
  cwd: string,
  repo: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; aborted?: boolean }> {
  if (!mutation.labels?.length) return { ok: true }
  return runGhCommand(
    ["gh", "issue", "edit", num, ...mutation.labels.flatMap((l) => ["--add-label", l])],
    cwd,
    repo,
    mutation,
    signal
  )
}

async function executeMilestoneSetMutation(
  mutation: MutationPayload,
  num: string,
  cwd: string,
  repo: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; aborted?: boolean }> {
  if (mutation.milestone == null) return { ok: true }
  return runGhCommand(
    ["gh", "issue", "edit", num, "--milestone", String(mutation.milestone)],
    cwd,
    repo,
    mutation,
    signal
  )
}

async function executeMutation(
  mutation: MutationPayload,
  cwd: string,
  repo: string,
  signal: AbortSignal | undefined,
  onResolutionComment: () => void
): Promise<{ ok: boolean; aborted?: boolean }> {
  const num = String(mutation.number)
  switch (mutation.type) {
    case "close":
      return runGhCommand(["gh", "issue", "close", num], cwd, repo, mutation, signal)
    case "comment":
      return executeCommentMutation(mutation, num, cwd, repo, signal)
    case "resolve":
      return executeResolveMutation(mutation, cwd, repo, signal, onResolutionComment)
    case "label_add":
      return executeLabelAddMutation(mutation, num, cwd, repo, signal)
    case "milestone_set":
      return executeMilestoneSetMutation(mutation, num, cwd, repo, signal)
    case "pr_comment":
    case "pr_merge":
    case "pr_review":
      return executePrMutation(mutation, num, cwd, repo, signal)
    default:
      return { ok: false }
  }
}

async function executeResolveMutation(
  mutation: MutationPayload,
  cwd: string,
  repo: string,
  signal: AbortSignal | undefined,
  onResolutionComment: () => void
): Promise<{ ok: boolean; aborted?: boolean }> {
  const num = String(mutation.number)
  if (mutation.body) {
    const commentRes = await runGhCommand(
      ["gh", "issue", "comment", num, "--body", mutation.body],
      cwd,
      repo,
      { ...mutation, type: "comment" },
      signal
    )
    if (commentRes.aborted) return { ok: false, aborted: true }
    if (!commentRes.ok) return { ok: false }
    // If the close is throttled, the next replay must not post the same comment again.
    onResolutionComment()
  }
  return runGhCommand(
    ["gh", "issue", "close", num],
    cwd,
    repo,
    { ...mutation, type: "close" },
    signal
  )
}

async function executePrMutation(
  mutation: MutationPayload,
  num: string,
  cwd: string,
  repo: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; aborted?: boolean }> {
  switch (mutation.type) {
    case "pr_comment":
      if (!mutation.body) return { ok: true }
      return runGhCommand(
        ["gh", "pr", "comment", num, "--body", mutation.body],
        cwd,
        repo,
        mutation,
        signal
      )
    case "pr_merge":
      return runGhCommand(["gh", "pr", "merge", num, "--squash"], cwd, repo, mutation, signal)
    case "pr_review": {
      const event = mutation.reviewEvent ?? "COMMENT"
      const args = ["gh", "pr", "review", num, `--${event.toLowerCase().replace("_", "-")}`]
      if (mutation.body) args.push("--body", mutation.body)
      return runGhCommand(args, cwd, repo, mutation, signal)
    }
    default:
      return { ok: false }
  }
}

async function runGhCommand(
  args: string[],
  cwd: string,
  repo: string,
  mutationForLog: MutationPayload,
  signal?: AbortSignal
): Promise<{ ok: boolean; aborted?: boolean }> {
  if (signal?.aborted) return { ok: false, aborted: true }

  const proc = Bun.spawn(args, {
    cwd,
    env: await githubEnvironment(args.slice(1), cwd, process.env, signal),
    stdout: "pipe",
    stderr: "pipe",
    signal,
  })
  const { stderr } = await readGhResult(proc, false, signal)

  if (signal?.aborted) return { ok: false, aborted: true }

  if (proc.exitCode === 0) return { ok: true }
  return handleReplayFallbackOrLog(
    { mutation: mutationForLog, cwd, repo, signal },
    stderr,
    proc.exitCode ?? 1
  )
}

interface ReplayExecContext {
  mutation: MutationPayload
  cwd: string
  repo: string
  signal?: AbortSignal
}

async function handleReplayFallbackOrLog(
  ctx: ReplayExecContext,
  stderr: string,
  exitCode: number
): Promise<{ ok: boolean; aborted?: boolean }> {
  if (isGraphQLRateLimited(stderr)) {
    const restResult = await tryMutationRestFallback(ctx.mutation, ctx.cwd, ctx.repo, ctx.signal)
    if (ctx.signal?.aborted) return { ok: false, aborted: true }
    if (restResult) return { ok: true }
  }
  logReplayExecFailed(ctx.repo, ctx.mutation, exitCode, stderr)
  return { ok: false }
}

/** Log a structured execution failure for a single mutation replay. */
function logReplayExecFailed(
  repo: string,
  mutation: MutationPayload,
  exitCode: number,
  stderr: string
): void {
  const detail = stderr.trim().slice(0, 200)
  debugLog(
    `[swiz] REPLAY_EXEC_FAILED repo=${repo} issue=#${mutation.number} type=${mutation.type} exit=${exitCode}${detail ? ` detail=${detail}` : ""}`
  )
}

// ─── Replay entrypoint used by CLI / dispatch ──────────────────────────────

export interface ReplayTarget {
  dir: string
  slug: string
}

/**
 * Decide whether this cwd can replay, reusing already-verified repository facts
 * when the caller has them.
 *
 * Dispatch resolves the repository capability once per event, so passing it here
 * skips the `gh` lookup, the `rev-parse`, and the remote lookup that this path
 * would otherwise repeat — the probes that ran even when the pending count was
 * about to come back zero (#752).
 */
export async function resolveReplayTarget(
  dir: string,
  capability: RepositoryCapability | undefined
): Promise<ReplayTarget | null> {
  if (capability) {
    if (!capability.hasGhCli || !capability.isRepo || !capability.repoSlug) return null
    return { dir: capability.canonicalRoot, slug: capability.repoSlug }
  }

  // Standalone path: no caller-verified capability, so probe directly. Kept so
  // hooks and CLI entry points that have no dispatch context still work.
  const { getRepoSlug, isGitRepo, hasGhCli } = await import("./git-helpers.ts")
  if (!hasGhCli()) return null
  if (!(await isGitRepo(dir))) return null
  const slug = await getRepoSlug(dir)
  return slug ? { dir, slug } : null
}

/**
 * Best-effort replay: resolve repo slug from cwd and drain pending mutations.
 * Catches all errors — never throws. Safe to call from any entry point.
 * Logs outcomes to stderr so failures are visible without blocking execution.
 *
 * Pass `capability` when the caller has already verified the repository this
 * dispatch is running against; omit it to probe standalone.
 */
export async function tryReplayPendingMutations(
  cwd?: string,
  capability?: RepositoryCapability
): Promise<void> {
  try {
    const dir = resolveSpawnCwd(cwd)
    const target = await resolveReplayTarget(dir, capability)
    if (!target) return

    const { getIssueStore } = await import("./issue-store.ts")
    const store = getIssueStore()
    // Read live rather than from the capability: a mutation queued moments ago
    // must not be stranded behind a cached count.
    const pending = store.pendingCount(target.slug)
    if (pending === 0) return

    const result = await replayPendingMutations(target.slug, target.dir, store)
    logReplayResult(result, pending, target.slug)
  } catch (err) {
    debugLog(`[swiz] REPLAY_INFRA_ERROR ${messageFromUnknownError(err)}`)
  }
}

/** Log the outcome of a replay attempt to stderr with structured error code. */
function logReplayResult(result: ReplayResult, originalCount: number, repo: string): void {
  const parts: string[] = []
  if (result.replayed > 0) parts.push(`${result.replayed} replayed`)
  if (result.failed > 0) parts.push(`${result.failed} failed`)
  if (result.discarded > 0) parts.push(`${result.discarded} discarded`)
  if (result.networkFailure) parts.push(`paused (${result.networkFailure})`)
  if (parts.length === 0) return
  debugLog(`[swiz] REPLAY_SUMMARY repo=${repo} pending=${originalCount} ${parts.join(", ")}`)
}
