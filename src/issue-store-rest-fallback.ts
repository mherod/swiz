import { debugLog } from "./debug.ts"
import {
  acquireGhSlot,
  observeGhApiIncludeOutput,
  parseGhApiIncludeOutput,
} from "./gh-rate-limit.ts"
import { githubEnvironment, githubIdentityCacheKey } from "./github-identity.ts"
import type { IssueStore, MutationPayload } from "./issue-store.ts"

// ─── GraphQL rate-limit classifier ─────────────────────────────────────────

/** Detect GraphQL rate-limit errors in gh CLI stderr output. */
export function isGraphQLRateLimited(stderr: string): boolean {
  return stderr.includes("API rate limit") && stderr.includes("GraphQL")
}

// ─── List REST fallback (issue/pr/run list) ─────────────────────────────────

export interface RestFallbackMapping {
  endpoint: string
  /** Transforms the raw REST response body into the shape expected by the caller. */
  normalize?: (raw: unknown) => unknown
  /**
   * Page the endpoint out instead of issuing a single request. Rows from every
   * page are concatenated and handed to `normalize` as one array, so the caller
   * sees the same shape either way. Paging stops early as soon as a page comes
   * back short, so small repos still cost exactly one request.
   */
  paginate?: RestPagination
}

export interface RestPagination {
  /** Rows requested per page (GitHub caps `per_page` at 100). */
  perPage: number
  /** Hard ceiling on requests, derived from the caller's `--limit` budget. */
  maxPages: number
}

export interface RestFallbackStats {
  requests: number
  notModified: number
  writes: number
}

export function asRecord(value: unknown): Record<string, any> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, any>) : null
}

function getGhFlagValue(args: string[], flag: string): string | null {
  const index = args.indexOf(flag)
  if (index === -1 || index + 1 >= args.length) return null
  return args[index + 1] ?? null
}

function getRestListState(args: string[]): "open" | "closed" | "all" {
  const state = getGhFlagValue(args, "--state")
  if (state === "closed" || state === "all" || state === "open") return state
  return "open"
}

function getRestPerPage(args: string[], fallback: number): number {
  const raw = Number.parseInt(getGhFlagValue(args, "--limit") ?? "", 10)
  if (!Number.isFinite(raw) || raw < 1) return fallback
  return Math.min(raw, 100)
}

function buildRepoListEndpoint(
  resource: "issues" | "pulls",
  args: string[],
  fallbackPerPage = 100
): string {
  const params = new URLSearchParams({
    state: getRestListState(args),
    per_page: String(getRestPerPage(args, fallbackPerPage)),
  })
  return `repos/{owner}/{repo}/${resource}?${params.toString()}`
}

/**
 * Translate the caller's `--limit` row budget into a page plan.
 *
 * `repos/{owner}/{repo}/issues` returns pull requests alongside issues and
 * `normalizeRestIssues` drops them afterwards, so a single page yields fewer
 * issues than rows requested. Paging by the row budget keeps the store whole
 * rather than losing one issue per open PR at the page boundary.
 */
function buildRepoListPagination(args: string[], fallbackPerPage = 100): RestPagination {
  const perPage = getRestPerPage(args, fallbackPerPage)
  const requested = Number.parseInt(getGhFlagValue(args, "--limit") ?? "", 10)
  const budget = Number.isFinite(requested) && requested > 0 ? requested : fallbackPerPage
  return { perPage, maxPages: Math.max(1, Math.ceil(budget / perPage)) }
}

/**
 * Append (or replace) the `page` query param on a REST endpoint.
 *
 * Page 1 is left bare — GitHub defaults to it, and keeping the first page's
 * URL identical to the pre-pagination one preserves every stored ETag key.
 */
function withPageParam(endpoint: string, page: number): string {
  if (page <= 1) return endpoint
  const [path, query = ""] = endpoint.split("?", 2)
  const params = new URLSearchParams(query)
  params.set("page", String(page))
  return `${path}?${params.toString()}`
}

function buildWorkflowRunsEndpoint(args: string[], fallbackPerPage = 20): string {
  const params = new URLSearchParams()
  const branch = getGhFlagValue(args, "--branch")
  if (branch) {
    params.set("branch", branch)
  }
  params.set("per_page", String(getRestPerPage(args, fallbackPerPage)))
  return `repos/{owner}/{repo}/actions/runs?${params.toString()}`
}

function normalizeRestWorkflowRuns(raw: unknown) {
  const data = raw as {
    workflow_runs?: Array<{
      head_sha: string
      id: number
      status: string
      conclusion: string | null
      html_url: string
    }>
  }
  return (data?.workflow_runs ?? []).map((r) => ({
    headSha: r.head_sha,
    databaseId: r.id,
    status: r.status,
    conclusion: r.conclusion ?? "",
    url: r.html_url,
  }))
}

function normalizeRestUser(user: unknown): { login: string } | null {
  const record = asRecord(user)
  const login = typeof record?.login === "string" ? record.login : null
  return login ? { login } : null
}

function normalizeRestLabels(
  labels: unknown
): Array<{ name: string; color: string; description: string }> {
  if (!Array.isArray(labels)) return []
  return labels
    .map((label) => {
      const record = asRecord(label)
      const name = typeof record?.name === "string" ? record.name : null
      if (!name) return null
      return {
        name,
        color: typeof record?.color === "string" ? record.color : "",
        description: typeof record?.description === "string" ? record.description : "",
      }
    })
    .filter(
      (label): label is { name: string; color: string; description: string } => label !== null
    )
}

function normalizeRestAssignees(assignees: unknown): Array<{ login: string }> {
  if (!Array.isArray(assignees)) return []
  return assignees
    .map((assignee) => normalizeRestUser(assignee))
    .filter((assignee): assignee is { login: string } => assignee !== null)
}

function normalizeRestIssues(raw: unknown): Array<{
  number: number
  title: string
  state: string
  labels: Array<{ name: string; color: string; description: string }>
  author: { login: string } | null
  assignees: Array<{ login: string }>
  updatedAt: string
}> {
  if (!Array.isArray(raw)) return []
  return raw
    .map((entry) => asRecord(entry))
    .filter((issue): issue is Record<string, any> => issue !== null && !("pull_request" in issue))
    .map((issue) => {
      const number = typeof issue.number === "number" ? issue.number : null
      const title = typeof issue.title === "string" ? issue.title : null
      const state = typeof issue.state === "string" ? issue.state : "open"
      const updatedAt = typeof issue.updated_at === "string" ? issue.updated_at : null
      if (!number || !title || !updatedAt) return null
      return {
        number,
        title,
        state,
        labels: normalizeRestLabels(issue.labels),
        author: normalizeRestUser(issue.user),
        assignees: normalizeRestAssignees(issue.assignees),
        updatedAt,
      }
    })
    .filter(
      (
        issue
      ): issue is {
        number: number
        title: string
        state: string
        labels: Array<{ name: string; color: string; description: string }>
        author: { login: string } | null
        assignees: Array<{ login: string }>
        updatedAt: string
      } => issue !== null
    )
}

function normalizeMergeable(value: unknown): string {
  if (typeof value === "string") return value
  if (value === true) return "MERGEABLE"
  if (value === false) return "CONFLICTING"
  return "UNKNOWN"
}

function extractRequiredPRFields(pr: Record<string, any>): {
  number: number | null
  title: string | null
  url: string | null
  createdAt: string | null
  updatedAt: string | null
} {
  return {
    number: typeof pr.number === "number" ? pr.number : null,
    title: typeof pr.title === "string" ? pr.title : null,
    url: typeof pr.html_url === "string" ? pr.html_url : null,
    createdAt: typeof pr.created_at === "string" ? pr.created_at : null,
    updatedAt: typeof pr.updated_at === "string" ? pr.updated_at : null,
  }
}

function extractOptionalPRFields(pr: Record<string, any>): {
  state: string
  headRefName: string | null
} {
  const state = typeof pr.state === "string" ? pr.state : "open"
  const head = asRecord(pr.head)
  const headRefName = typeof head?.ref === "string" ? head.ref : null
  return { state, headRefName }
}

function validatePullRequestFields(pr: Record<string, any>): {
  number: number
  title: string
  state: string
  url: string
  createdAt: string
  updatedAt: string
  headRefName: string
} | null {
  const required = extractRequiredPRFields(pr)
  const optional = extractOptionalPRFields(pr)

  if (
    !required.number ||
    !required.title ||
    !required.url ||
    !required.createdAt ||
    !required.updatedAt ||
    !optional.headRefName
  ) {
    return null
  }

  return {
    number: required.number,
    title: required.title,
    state: optional.state,
    url: required.url,
    createdAt: required.createdAt,
    updatedAt: required.updatedAt,
    headRefName: optional.headRefName,
  }
}

function normalizePullRequest(pr: Record<string, any>) {
  const fields = validatePullRequestFields(pr)
  if (!fields) return null

  return {
    number: fields.number,
    title: fields.title,
    state: fields.state,
    headRefName: fields.headRefName,
    author: normalizeRestUser(pr.user),
    reviewDecision: "",
    statusCheckRollup: [] as unknown[],
    mergeable: normalizeMergeable(pr.mergeable),
    url: fields.url,
    createdAt: fields.createdAt,
    updatedAt: fields.updatedAt,
  }
}

function normalizeRestPullRequests(raw: unknown): Array<{
  number: number
  title: string
  state: string
  headRefName: string
  author: { login: string } | null
  reviewDecision: string
  statusCheckRollup: unknown[]
  mergeable: string
  url: string
  createdAt: string
  updatedAt: string
}> {
  if (!Array.isArray(raw)) return []
  return raw
    .map((entry) => asRecord(entry))
    .filter((pr): pr is Record<string, any> => pr !== null)
    .map((pr) => normalizePullRequest(pr))
    .filter(
      (
        pr
      ): pr is {
        number: number
        title: string
        state: string
        headRefName: string
        author: { login: string } | null
        reviewDecision: string
        statusCheckRollup: unknown[]
        mergeable: string
        url: string
        createdAt: string
        updatedAt: string
      } => pr !== null
    )
}

/**
 * Lookup table mapping `gh <entity> list` commands to REST API fallbacks.
 * The `normalize` function adapts REST response shapes to match gh CLI output shapes.
 */
const REST_FALLBACK_MAP: Record<string, RestFallbackMapping> = {
  "release:list": {
    endpoint: "repos/{owner}/{repo}/releases?per_page=30",
    normalize: (raw) => {
      const releases = raw as Array<{
        tag_name: string
        name: string
        draft: boolean
        prerelease: boolean
        published_at: string | null
        created_at: string
      }>
      return releases.map((r) => ({
        tagName: r.tag_name,
        name: r.name,
        isDraft: r.draft,
        isPrerelease: r.prerelease,
        publishedAt: r.published_at ?? r.created_at,
        createdAt: r.created_at,
      }))
    },
  },
  "label:list": { endpoint: "repos/{owner}/{repo}/labels?per_page=100" },
  "milestone:list": {
    endpoint: "repos/{owner}/{repo}/milestones?state=open&per_page=100",
    normalize: (raw) => {
      const milestones = raw as Array<{
        number: number
        title: string
        description: string | null
        state: string
        due_on: string | null
        open_issues: number
        closed_issues: number
      }>
      return milestones.map((m) => ({
        number: m.number,
        title: m.title,
        description: m.description ?? "",
        state: m.state,
        dueOn: m.due_on,
        openIssues: m.open_issues,
        closedIssues: m.closed_issues,
      }))
    },
  },
  "repo:list": {
    endpoint: "user/repos?per_page=100",
    normalize: (raw) => {
      const repos = raw as Array<{
        name: string
        full_name: string
        description: string | null
        private: boolean
        html_url: string
      }>
      return repos.map((r) => ({
        name: r.name,
        nameWithOwner: r.full_name,
        description: r.description ?? "",
        isPrivate: r.private,
        url: r.html_url,
      }))
    },
  },
  "workflow:list": {
    endpoint: "repos/{owner}/{repo}/actions/workflows?per_page=100",
    normalize: (raw) => {
      const data = raw as {
        workflows?: Array<{
          id: number
          name: string
          path: string
          state: string
        }>
      }
      return (data.workflows ?? []).map((w) => ({
        id: w.id,
        name: w.name,
        path: w.path,
        state: w.state,
      }))
    },
  },
  "secret:list": {
    endpoint: "repos/{owner}/{repo}/actions/secrets?per_page=100",
    normalize: (raw) => {
      const data = raw as {
        secrets?: Array<{
          name: string
          created_at: string
          updated_at: string
        }>
      }
      return (data.secrets ?? []).map((s) => ({
        name: s.name,
        createdAt: s.created_at,
        updatedAt: s.updated_at,
      }))
    },
  },
  "variable:list": {
    endpoint: "repos/{owner}/{repo}/actions/variables?per_page=100",
    normalize: (raw) => {
      const data = raw as {
        variables?: Array<{
          name: string
          value: string
          created_at: string
          updated_at: string
        }>
      }
      return (data.variables ?? []).map((v) => ({
        name: v.name,
        value: v.value,
        createdAt: v.created_at,
        updatedAt: v.updated_at,
      }))
    },
  },
  "environment:list": {
    endpoint: "repos/{owner}/{repo}/environments?per_page=100",
    normalize: (raw) => {
      const data = raw as {
        environments?: Array<{
          id: number
          name: string
          created_at: string
          updated_at: string
        }>
      }
      return (data.environments ?? []).map((e) => ({
        id: e.id,
        name: e.name,
        createdAt: e.created_at,
        updatedAt: e.updated_at,
      }))
    },
  },
}

/**
 * Map a `gh <entity> list` command to its REST API fallback.
 * Returns null if the command has no REST equivalent.
 *
 * Exported for unit testing.
 */
export function ghListToRestFallback(args: string[]): RestFallbackMapping | null {
  if (args[0] === "issue" && args[1] === "list") {
    return {
      endpoint: buildRepoListEndpoint("issues", args),
      normalize: normalizeRestIssues,
      paginate: buildRepoListPagination(args),
    }
  }
  if (args[0] === "pr" && args[1] === "list") {
    return {
      endpoint: buildRepoListEndpoint("pulls", args),
      normalize: normalizeRestPullRequests,
      paginate: buildRepoListPagination(args),
    }
  }
  if (args[0] === "run" && args[1] === "list") {
    return {
      endpoint: buildWorkflowRunsEndpoint(args),
      normalize: normalizeRestWorkflowRuns,
    }
  }
  return REST_FALLBACK_MAP[`${args[0]}:${args[1]}`] ?? null
}

/** Fetch via REST API for a mapped gh list command. */
export async function fetchViaRest(
  endpoint: string,
  cwd: string,
  etagValue?: string | null,
  signal?: AbortSignal
): Promise<{ status: number | null; headers: Record<string, string>; body: string } | null> {
  if (signal?.aborted) return null
  await acquireGhSlot()
  if (signal?.aborted) return null
  const args = ["api", "--include", endpoint]
  if (etagValue) {
    args.push("-H", `If-None-Match: ${etagValue}`)
  }
  const proc = Bun.spawn(["gh", ...args], {
    cwd,
    env: await githubEnvironment(args, cwd, process.env, signal),
    stdout: "pipe",
    stderr: "pipe",
    signal,
  })
  const [stdout] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited
  if (signal?.aborted) return null
  return parseRestResponse(proc.exitCode, stdout)
}

function parseRestResponse(
  exitCode: number | null,
  stdout: string
): { status: number | null; headers: Record<string, string>; body: string } | null {
  const parsed = parseGhApiIncludeOutput(stdout)
  observeGhApiIncludeOutput(stdout)
  if (parsed.status === 304) {
    return { status: 304, headers: parsed.headers, body: "" }
  }
  if (exitCode !== 0) return null
  if (parsed.status === null) {
    return { status: 200, headers: {}, body: parsed.body }
  }
  return parsed
}

function parseNormalizedBody<T>(data: string, normalize?: (body: unknown) => unknown): T | null {
  try {
    const bodyObj = JSON.parse(data)
    return (normalize ? normalize(bodyObj) : bodyObj) as T
  } catch {
    return null
  }
}

interface RestResponseContext {
  repo: string
  mapping: RestFallbackMapping
  store: IssueStore
  stats?: RestFallbackStats
}

function handleRestSuccess<T>(
  result: { status?: number | null | undefined; headers: Record<string, string>; body: string },
  ctx: RestResponseContext
): T | null {
  const etag = result.headers.etag
  if (etag) {
    if (ctx.stats) ctx.stats.writes++
    debugLog(`[swiz] REST_CACHE_WRITE etag=${etag} for ${ctx.mapping.endpoint}`)
    ctx.store.setHttpCache(ctx.repo, ctx.mapping.endpoint, etag, result.body)
  }
  return parseNormalizedBody<T>(result.body, ctx.mapping.normalize)
}

function handleRestResponse<T>(
  result: { status?: number | null | undefined; headers: Record<string, string>; body: string },
  cached: { data: string; etag: string } | null,
  ctx: RestResponseContext
): T | null {
  if (result.status === 304 && cached) {
    if (ctx.stats) ctx.stats.notModified++
    debugLog(`[swiz] REST_CACHE_HIT (304 Not Modified) for ${ctx.mapping.endpoint}`)
    return parseNormalizedBody<T>(cached.data, ctx.mapping.normalize)
  }

  if (isRestSuccess(result.status)) {
    return handleRestSuccess<T>(result, ctx)
  }

  return null
}

/** True for a 2xx REST status. */
function isRestSuccess(status: number | null | undefined): boolean {
  return typeof status === "number" && status >= 200 && status < 300
}

async function resolveRestContext(
  args: string[],
  cwd: string,
  store?: IssueStore
): Promise<{
  repo: string
  mapping: RestFallbackMapping
  store: IssueStore
  endpoint: string
} | null> {
  const mapping = ghListToRestFallback(args)
  if (!mapping) {
    debugLog(`[swiz] NO_REST_FALLBACK for ${args.join(" ")} — no REST endpoint mapping registered`)
    return null
  }

  const { getRepoSlug } = await import("./git-helpers.ts")
  const repo = `${(await getRepoSlug(cwd)) ?? "unknown"}\x00${await githubIdentityCacheKey(args, cwd)}`

  const { getIssueStore } = await import("./issue-store.ts")
  const s = store ?? getIssueStore()
  return { repo, mapping, store: s, endpoint: mapping.endpoint }
}

async function executeRestQuery<T>(
  args: string[],
  cwd: string,
  ctx: { repo: string; mapping: RestFallbackMapping; store: IssueStore; endpoint: string },
  stats?: RestFallbackStats,
  signal?: AbortSignal
): Promise<T | null> {
  if (ctx.mapping.paginate) {
    debugLog(`[swiz] REST_QUERY (paginated) for ${args.join(" ")}`)
    return fetchPaginatedRest<T>(cwd, ctx, ctx.mapping.paginate, stats, signal)
  }

  const cached = ctx.store.getHttpCache(ctx.repo, ctx.endpoint)
  debugLog(`[swiz] REST_QUERY for ${args.join(" ")} (cached etag: ${cached?.etag})`)
  if (stats) stats.requests++
  const result = await fetchViaRest(ctx.endpoint, cwd, cached?.etag, signal)
  if (result === null || signal?.aborted) return null

  return handleRestResponse<T>(result, cached, {
    repo: ctx.repo,
    mapping: ctx.mapping,
    store: ctx.store,
    stats,
  })
}

/**
 * Fetch one page and return its raw JSON body, honouring the per-endpoint
 * ETag cache. Each page caches under its own `page=N` endpoint key.
 */
async function fetchRestPageBody(
  endpoint: string,
  cwd: string,
  ctx: { repo: string; store: IssueStore },
  stats?: RestFallbackStats,
  signal?: AbortSignal
): Promise<string | null> {
  const cached = ctx.store.getHttpCache(ctx.repo, endpoint)
  if (stats) stats.requests++
  const result = await fetchViaRest(endpoint, cwd, cached?.etag, signal)
  if (result === null || signal?.aborted) return null

  if (result.status === 304 && cached) return notModifiedPageBody(endpoint, cached, stats)
  if (!isRestSuccess(result.status)) return null

  cacheRestPage(endpoint, result, ctx, stats)
  return result.body
}

/** Serve a page from cache after a 304, recording the saved round trip. */
function notModifiedPageBody(
  endpoint: string,
  cached: { data: string },
  stats?: RestFallbackStats
): string {
  if (stats) stats.notModified++
  debugLog(`[swiz] REST_CACHE_HIT (304 Not Modified) for ${endpoint}`)
  return cached.data
}

/** Store a page's ETag payload under its own endpoint key, when one was sent. */
function cacheRestPage(
  endpoint: string,
  result: { headers: Record<string, string>; body: string },
  ctx: { repo: string; store: IssueStore },
  stats?: RestFallbackStats
): void {
  const etag = result.headers.etag
  if (!etag) return
  if (stats) stats.writes++
  debugLog(`[swiz] REST_CACHE_WRITE etag=${etag} for ${endpoint}`)
  ctx.store.setHttpCache(ctx.repo, endpoint, etag, result.body)
}

/**
 * Walk pages until one comes back short, then normalize the concatenated rows.
 *
 * Any page that fails aborts the whole read (returns null) so the caller falls
 * back to the gh CLI, which paginates for itself. Returning the pages gathered
 * so far would hand back a silently truncated backlog — the exact failure this
 * pagination exists to remove.
 */
async function fetchPaginatedRest<T>(
  cwd: string,
  ctx: { repo: string; mapping: RestFallbackMapping; store: IssueStore; endpoint: string },
  paginate: RestPagination,
  stats?: RestFallbackStats,
  signal?: AbortSignal
): Promise<T | null> {
  const rows: unknown[] = []
  for (let page = 1; page <= paginate.maxPages; page++) {
    if (signal?.aborted) return null
    const body = await fetchRestPageBody(withPageParam(ctx.endpoint, page), cwd, ctx, stats, signal)
    if (body === null) return null

    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      return null
    }
    if (!Array.isArray(parsed)) return null

    rows.push(...parsed)
    if (parsed.length < paginate.perPage) break
  }
  return (ctx.mapping.normalize ? ctx.mapping.normalize(rows) : rows) as T
}

/**
 * Fetch a mapped gh list command via REST API.
 * Returns null if no REST mapping exists for the command or if REST fails.
 *
 * Exported for unit testing.
 */
export async function tryRestFallback<T>(
  args: string[],
  cwd: string,
  store?: IssueStore,
  stats?: RestFallbackStats,
  signal?: AbortSignal
): Promise<T | null> {
  if (signal?.aborted) return null
  const ctx = await resolveRestContext(args, cwd, store)
  if (!ctx || signal?.aborted) return null
  return executeRestQuery<T>(args, cwd, ctx, stats, signal)
}

// ─── Mutation REST fallback (used when GraphQL is rate-limited) ───────────

async function executeMutationCommand(
  args: string[],
  cwd: string,
  stdin?: Response,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) return false
  await acquireGhSlot()
  if (signal?.aborted) return false
  const proc = Bun.spawn(["gh", "api", "--include", ...args], {
    cwd,
    env: await githubEnvironment(["api", ...args], cwd, process.env, signal),
    stdout: "pipe",
    stderr: "pipe",
    ...(stdin && { stdin }),
    signal,
  })
  const [stdout] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited
  if (signal?.aborted) return false
  if (stdout.trim()) observeGhApiIncludeOutput(stdout)
  return proc.exitCode === 0
}

function buildCreateMutationArgs(
  mutation: MutationPayload,
  repo: string
): { args: string[]; stdin: Response } | null {
  if (!mutation.title) return null
  const payload: Record<string, any> = { title: mutation.title }
  if (mutation.body) payload.body = mutation.body
  if (mutation.labels?.length) payload.labels = mutation.labels
  return {
    args: [`repos/${repo}/issues`, "-X", "POST", "--input", "-"],
    stdin: new Response(JSON.stringify(payload)),
  }
}

function buildCommentMutationArgs(
  mutation: MutationPayload,
  repo: string,
  num: string
): { args: string[] } | null {
  if (!mutation.body) return null
  return { args: [`repos/${repo}/issues/${num}/comments`, "-f", `body=${mutation.body}`] }
}

function buildMutationArgs(
  mutation: MutationPayload,
  repo: string,
  num: string
): { args: string[]; stdin?: Response } | null {
  switch (mutation.type) {
    case "close":
      return { args: [`repos/${repo}/issues/${num}`, "-X", "PATCH", "-f", "state=closed"] }
    case "comment": {
      return buildCommentMutationArgs(mutation, repo, num)
    }
    case "label_add":
      if (!mutation.labels?.length) return null
      return {
        args: [`repos/${repo}/issues/${num}/labels`, "-X", "POST", "--input", "-"],
        stdin: new Response(JSON.stringify({ labels: mutation.labels })),
      }
    case "milestone_set":
      if (mutation.milestone == null) return null
      return {
        args: [
          `repos/${repo}/issues/${num}`,
          "-X",
          "PATCH",
          "-f",
          `milestone=${String(mutation.milestone)}`,
        ],
      }
    case "create":
      return buildCreateMutationArgs(mutation, repo)
    default:
      return null
  }
}

/** Attempt REST API fallback for a mutation when GraphQL is rate-limited. */
export async function tryMutationRestFallback(
  mutation: MutationPayload,
  cwd: string,
  repo: string,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) return false
  const num = String(mutation.number)
  debugLog(`[swiz] REST_FALLBACK_MUTATION repo=${repo} issue=#${num} type=${mutation.type}`)

  const cmd = buildMutationArgs(mutation, repo, num)
  if (!cmd) return mutation.type !== "create"

  return executeMutationCommand(cmd.args, cwd, cmd.stdin, signal)
}
