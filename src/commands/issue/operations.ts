import { debugLog } from "../../debug.ts"
import { abortGhCall, assertGhCallAvailable } from "../../gh-call-window.ts"
import { acquireGhSlot, observeGhApiIncludeOutput } from "../../gh-rate-limit.ts"
import { readGhResult } from "../../gh-response.ts"
import { getRepoSlug, issueState } from "../../git-helpers.ts"
import { githubEnvironment } from "../../github-identity.ts"
import { GithubNetworkError } from "../../github-network.ts"
import { getIssueStore, isGraphQLRateLimited } from "../../issue-store.ts"
import { syncUpstreamState, type UpstreamSyncResult } from "../../issue-store-sync.ts"

const ONE_HOUR_MS = 60 * 60 * 1000

interface GhCommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface IssueOperationDependencies {
  cwd?: string
  getRepoSlug?: typeof getRepoSlug
  issueState?: typeof issueState
  acquireGhSlot?: typeof acquireGhSlot
  runGh?: (args: string[], cwd: string) => Promise<GhCommandResult>
}

async function runGhCommand(args: string[], cwd: string): Promise<GhCommandResult> {
  const proc = Bun.spawn(["gh", ...args], {
    cwd,
    env: await githubEnvironment(args, cwd),
    stdout: "pipe",
    stderr: "pipe",
  })
  const { stdout, stderr } = await readGhResult(
    proc,
    args[0] === "api" && args.includes("--include")
  )
  return { exitCode: proc.exitCode ?? 1, stdout, stderr }
}

function resolveDependencies(overrides: IssueOperationDependencies = {}) {
  return {
    cwd: overrides.cwd ?? process.cwd(),
    getRepoSlug: overrides.getRepoSlug ?? getRepoSlug,
    issueState: overrides.issueState ?? issueState,
    acquireGhSlot: overrides.acquireGhSlot ?? acquireGhSlot,
    runGh: overrides.runGh ?? runGhCommand,
  }
}

/** Surface domain refusals consistently from explicit and automatic CLI refreshes. */
export function assertSyncAccepted(result: UpstreamSyncResult): void {
  if (result.networkFailure) throw new GithubNetworkError(result.networkFailure)
  if (result.rateLimited) abortGhCall()
  if (!result.refused) return
  const { targetRepo, cwdRepo } = result.refused
  throw new Error(
    `Refusing to sync "${targetRepo}": current checkout origin is "${cwdRepo}". ` +
      "Run from the target repository's checkout."
  )
}

/** Sync upstream state if the local store hasn't been refreshed in the last hour. */
export async function ensureFreshData(repo: string, cwd: string): Promise<void> {
  const store = getIssueStore()
  if (store.isNoOp) return
  const fresh = store.listIssues(repo, ONE_HOUR_MS)
  if (fresh.length > 0) return
  assertGhCallAvailable()
  console.log(`🔄 Data stale (>1h) — syncing ${repo}...`)
  assertSyncAccepted(await syncUpstreamState(repo, cwd))
}

/** Close an issue via REST API fallback when GraphQL is rate-limited. */
async function closeIssueViaRest(
  slug: string,
  number: string,
  cwd: string,
  runGh: (args: string[], cwd: string) => Promise<GhCommandResult>
): Promise<boolean> {
  debugLog(`[swiz] REST_FALLBACK closing issue #${number} on ${slug}`)
  const result = await runGh(
    ["api", "--include", `repos/${slug}/issues/${number}`, "-X", "PATCH", "-f", "state=closed"],
    cwd
  )
  if (result.stdout.trim()) observeGhApiIncludeOutput(result.stdout)
  return result.exitCode === 0
}

/** Comment on an issue via REST API fallback when GraphQL is rate-limited. */
async function commentViaRest(
  slug: string,
  number: string,
  body: string,
  cwd: string,
  runGh: (args: string[], cwd: string) => Promise<GhCommandResult>
): Promise<boolean> {
  debugLog(`[swiz] REST_FALLBACK commenting on issue #${number} on ${slug}`)
  const result = await runGh(
    ["api", "--include", `repos/${slug}/issues/${number}/comments`, "-f", `body=${body}`],
    cwd
  )
  if (result.stdout.trim()) observeGhApiIncludeOutput(result.stdout)
  return result.exitCode === 0
}

function removeFromStore(slug: string | null, number: string): void {
  if (!slug) return
  try {
    getIssueStore().removeIssue(slug, parseInt(number, 10))
  } catch {}
}

interface FailedIssueMutation {
  slug: string | null
  number: string
  stderr: string
  exitCode: number
  cwd: string
  runGh: (args: string[], cwd: string) => Promise<GhCommandResult>
}

async function handleCloseFailure(failure: FailedIssueMutation): Promise<void> {
  if (isGraphQLRateLimited(failure.stderr) && failure.slug) {
    if (await closeIssueViaRest(failure.slug, failure.number, failure.cwd, failure.runGh)) {
      removeFromStore(failure.slug, failure.number)
      return
    }
  }
  if (failure.slug) {
    try {
      getIssueStore().queueMutation(failure.slug, {
        type: "close",
        number: parseInt(failure.number, 10),
      })
    } catch {}
  }
  throw new Error(`gh issue close failed with exit code ${failure.exitCode}`)
}

interface FailedCommentMutation extends FailedIssueMutation {
  body: string
}

async function handleCommentFailure(failure: FailedCommentMutation): Promise<void> {
  if (
    isGraphQLRateLimited(failure.stderr) &&
    failure.slug &&
    (await commentViaRest(failure.slug, failure.number, failure.body, failure.cwd, failure.runGh))
  ) {
    return
  }
  if (failure.slug) {
    try {
      getIssueStore().queueMutation(failure.slug, {
        type: "comment",
        number: parseInt(failure.number, 10),
        body: failure.body,
      })
    } catch {}
  }
  throw new Error(`gh issue comment failed with exit code ${failure.exitCode}`)
}

export async function closeIssue(
  number: string,
  overrides: IssueOperationDependencies = {}
): Promise<void> {
  const dependencies = resolveDependencies(overrides)
  const { cwd } = dependencies
  const slug = await dependencies.getRepoSlug(cwd)
  if (slug) await ensureFreshData(slug, cwd)
  const state = await dependencies.issueState(number, cwd)
  if (state !== "OPEN") {
    console.log(`  Issue #${number} is already ${state ?? "unknown"} — skipping close.`)
    return
  }

  await dependencies.acquireGhSlot()
  const result = await dependencies.runGh(["issue", "close", number], cwd)

  if (result.exitCode !== 0) {
    await handleCloseFailure({
      slug,
      number,
      stderr: result.stderr,
      exitCode: result.exitCode,
      cwd,
      runGh: dependencies.runGh,
    })
    return
  }
  removeFromStore(slug, number)
}

export async function commentOnIssue(
  number: string,
  body: string,
  overrides: IssueOperationDependencies = {}
): Promise<void> {
  const dependencies = resolveDependencies(overrides)
  const { cwd } = dependencies
  const slug = await dependencies.getRepoSlug(cwd)
  if (slug) await ensureFreshData(slug, cwd)
  const state = await dependencies.issueState(number, cwd)

  if (state !== "OPEN") {
    console.log(`  Issue #${number} is already ${state ?? "unknown"} — skipping comment.`)
    return
  }

  await dependencies.acquireGhSlot()
  const result = await dependencies.runGh(["issue", "comment", number, "--body", body], cwd)

  if (result.exitCode !== 0) {
    await handleCommentFailure({
      slug,
      number,
      body,
      stderr: result.stderr,
      exitCode: result.exitCode,
      cwd,
      runGh: dependencies.runGh,
    })
  }
}

export interface ResolveResult {
  issueNumber: string
  finalState: "OPEN" | "CLOSED" | null
  alreadyClosed: boolean
  commentPosted: boolean
  closedNow: boolean
}

async function postComment(
  number: string,
  body: string,
  cwd: string,
  slug: string | null,
  dependencies: ReturnType<typeof resolveDependencies>
): Promise<void> {
  await dependencies.acquireGhSlot()
  const result = await dependencies.runGh(["issue", "comment", number, "--body", body], cwd)
  if (result.exitCode === 0) return
  await handleCommentFailure({
    slug,
    number,
    body,
    stderr: result.stderr,
    exitCode: result.exitCode,
    cwd,
    runGh: dependencies.runGh,
  })
}

async function closeAndRemove(
  number: string,
  cwd: string,
  slug: string | null,
  dependencies: ReturnType<typeof resolveDependencies>
): Promise<void> {
  await dependencies.acquireGhSlot()
  const result = await dependencies.runGh(["issue", "close", number], cwd)

  if (result.exitCode !== 0) {
    if (isGraphQLRateLimited(result.stderr) && slug) {
      if (await closeIssueViaRest(slug, number, cwd, dependencies.runGh)) {
        try {
          getIssueStore().removeIssue(slug, parseInt(number, 10))
        } catch {}
        return
      }
    }

    if (slug) {
      try {
        getIssueStore().queueMutation(slug, { type: "close", number: parseInt(number, 10) })
      } catch {}
    }
    throw new Error(`gh issue close failed with exit code ${result.exitCode}`)
  }
  if (slug) {
    try {
      getIssueStore().removeIssue(slug, parseInt(number, 10))
    } catch {}
  }
}

export async function resolveIssue(
  number: string,
  body?: string,
  overrides: IssueOperationDependencies = {}
): Promise<ResolveResult> {
  const dependencies = resolveDependencies(overrides)
  const { cwd } = dependencies
  const slug = await dependencies.getRepoSlug(cwd)
  if (slug) await ensureFreshData(slug, cwd)
  const state = await dependencies.issueState(number, cwd)
  const alreadyClosed = state !== "OPEN"

  let commentPosted = false
  if (body) {
    await postComment(number, body, cwd, slug, dependencies)
    commentPosted = true
  }

  let closedNow = false
  if (!alreadyClosed) {
    await closeAndRemove(number, cwd, slug, dependencies)
    closedNow = true
  }

  if (alreadyClosed) {
    console.log(
      `  Issue #${number} was already ${state ?? "unknown"}.${commentPosted ? " Resolution comment posted." : ""} No close action taken.`
    )
  } else {
    console.log(
      `  Issue #${number} resolved.${commentPosted ? " Comment posted." : ""} Issue closed.`
    )
  }

  return {
    issueNumber: number,
    finalState: alreadyClosed ? state : "CLOSED",
    alreadyClosed,
    commentPosted,
    closedNow,
  }
}
