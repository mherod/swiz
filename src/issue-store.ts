/**
 * Local SQLite-backed repo-scoped sync store with GitHub sync fallback.
 * Uses Bun's built-in SQLite support — no external dependencies.
 *
 * Tables:
 * - `issues`: TTL-cached issue read store (refreshed on successful gh calls)
 * - `pull_requests`: TTL-cached PR read store
 * - `ci_status`: TTL-cached CI run status per commit SHA
 * - `pending_mutations`: Queued outbound mutations for offline replay
 * - `session_commits`: Last commit timestamp per project key + session
 * - `session_branch_claims`: Expiring verified commit chains per checkout
 */

import { Database, type Statement } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"

import { debugLog } from "./debug.ts"
import { acquireGhSlot, observeGhApiIncludeOutput } from "./gh-rate-limit.ts"
import { readGhResult } from "./gh-response.ts"
import { githubEnvironment } from "./github-identity.ts"
import { getHomeDirWithFallback } from "./home.ts"
import {
  type DashboardStoreList,
  dashboardListLimit,
  dashboardListSql,
} from "./issue-store-dashboard.ts"
import {
  asRecord as asRecordImpl,
  ghListToRestFallback as ghListToRestFallbackImpl,
  isGraphQLRateLimited as isGraphQLRateLimitedImpl,
  type RestFallbackMapping,
  type RestFallbackStats,
  tryRestFallback as tryRestFallbackImpl,
} from "./issue-store-rest-fallback.ts"
import type { PrBranchDetail } from "./pr-branch-detail.ts"
import type { RepositoryCapability } from "./repository-capability.ts"
import { SessionBranchClaimStore } from "./session-branch-claims.ts"
import { SessionEditObservationStore } from "./session-edit-observations.ts"
import { SessionFileClaimStore } from "./session-file-claims.ts"

// ─── Retention limits ───────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Size bounds for the shared database (target: well under 100MB on disk).
 * Raw GitHub event payloads average ~10KB and ETag bodies ~30KB, so these two
 * row caps are what keep the file small; the age limits tidy the rest.
 */
export const ISSUE_STORE_RETENTION = {
  issueEventsPerRepo: 100,
  issueEventsTotal: 1_000,
  httpCacheRows: 300,
  httpCacheMaxAgeMs: 7 * DAY_MS,
  staleRowMaxAgeMs: 30 * DAY_MS,
  finishedObservationMaxAgeMs: 7 * DAY_MS,
  /** Only rewrite the file when at least this much would be reclaimed. */
  vacuumMinFreeBytes: 8 * 1024 * 1024,
} as const

export const ISSUE_STORE_MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000
/** First pass waits for daemon startup to settle; the initial prune of a large file blocks briefly. */
const ISSUE_STORE_MAINTENANCE_STARTUP_DELAY_MS = 60 * 1000

export interface IssueStoreMaintenanceResult {
  deletedRows: number
  vacuumed: boolean
  /** Database file size after the pass (pages × page size). */
  bytes: number
}

// ─── Types ──────────────────────────────────────────────────────────────────

export interface CachedIssue {
  repo: string
  number: number
  data: string // JSON blob matching gh issue list output
  synced_at: number
}

export interface PendingMutation {
  id: number
  repo: string
  mutation: string // JSON: {type:"close"|"comment"|"resolve", number, body?}
  created_at: number
  last_attempt: number | null
  attempts: number
}

export interface CachedPullRequest {
  repo: string
  number: number
  data: string // JSON blob matching gh pr list output
  synced_at: number
}

export interface CachedCiStatus {
  repo: string
  sha: string
  data: string // JSON blob: {status, conclusion, run_id, url, jobs}
  synced_at: number
}

export interface CachedComment {
  repo: string
  issue_number: number
  comment_id: number
  data: string // JSON blob matching gh issue comment output
  synced_at: number
}

export interface SessionEditRecord {
  project_key: string
  session_id: string
  file_path: string
  updated_at: number
}

export interface SessionCommitRecord {
  project_key: string
  session_id: string
  last_commit_at: number
  updated_at: number
}

export type MutationType =
  | "close"
  | "comment"
  | "resolve"
  | "pr_comment"
  | "pr_merge"
  | "pr_review"
  | "label_add"
  | "milestone_set"
  | "create"

export interface MutationPayload {
  type: MutationType
  number: number
  body?: string
  /** For pr_review: "APPROVE" | "REQUEST_CHANGES" | "COMMENT" */
  reviewEvent?: string
  /** For label_add: label names to add */
  labels?: string[]
  /** For milestone_set: milestone number */
  milestone?: number
  /** For create: issue title */
  title?: string
}

const ISSUE_STORE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS issues (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    data TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number)
  );
  CREATE TABLE IF NOT EXISTS pull_requests (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    data TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number)
  );
  CREATE TABLE IF NOT EXISTS ci_status (
    repo TEXT NOT NULL,
    sha TEXT NOT NULL,
    data TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (repo, sha)
  );
  CREATE TABLE IF NOT EXISTS pending_mutations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    mutation TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_attempt INTEGER,
    attempts INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS ci_branch_runs (
    repo TEXT NOT NULL,
    branch TEXT NOT NULL,
    data TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (repo, branch)
  );
  CREATE TABLE IF NOT EXISTS pr_branch_detail (
    repo TEXT NOT NULL,
    branch TEXT NOT NULL,
    data TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (repo, branch)
  );
  CREATE TABLE IF NOT EXISTS issue_comments (
    repo TEXT NOT NULL,
    issue_number INTEGER NOT NULL,
    comment_id INTEGER NOT NULL,
    data TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (repo, comment_id)
  );
  CREATE INDEX IF NOT EXISTS idx_issue_comments_repo_issue
  ON issue_comments (repo, issue_number);
  CREATE TABLE IF NOT EXISTS labels (
    repo TEXT NOT NULL,
    name TEXT NOT NULL,
    data TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (repo, name)
  );
  CREATE TABLE IF NOT EXISTS milestones (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    data TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number)
  );
  CREATE TABLE IF NOT EXISTS branch_protection (
    repo TEXT NOT NULL,
    branch TEXT NOT NULL,
    data TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (repo, branch)
  );
  CREATE TABLE IF NOT EXISTS issue_events (
    repo TEXT NOT NULL,
    event_id INTEGER NOT NULL,
    issue_number INTEGER,
    event_type TEXT NOT NULL,
    actor TEXT,
    created_at TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (repo, event_id)
  );
  CREATE INDEX IF NOT EXISTS idx_issue_events_repo_created
  ON issue_events (repo, created_at);
  CREATE INDEX IF NOT EXISTS idx_issue_events_repo_issue
  ON issue_events (repo, issue_number);
  CREATE TABLE IF NOT EXISTS sync_cursors (
    repo TEXT NOT NULL,
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (repo, kind)
  );
  CREATE TABLE IF NOT EXISTS http_cache (
    repo TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    etag TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (repo, endpoint)
  );
  CREATE TABLE IF NOT EXISTS session_commits (
    project_key TEXT NOT NULL,
    session_id TEXT NOT NULL,
    last_commit_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (project_key, session_id)
  );
  CREATE INDEX IF NOT EXISTS idx_session_commits_project_last_commit
  ON session_commits (project_key, last_commit_at);
  CREATE TABLE IF NOT EXISTS session_edits (
    project_key TEXT NOT NULL,
    session_id TEXT NOT NULL,
    file_path TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (project_key, session_id, file_path)
  );
  CREATE INDEX IF NOT EXISTS idx_session_edits_project_session
  ON session_edits (project_key, session_id);
  CREATE INDEX IF NOT EXISTS idx_session_edits_project_file
  ON session_edits (project_key, file_path, updated_at);
`

// ─── IssueStoreReader ────────────────────────────────────────────────────────

/**
 * Shared read interface for issue/PR stores. Async to accommodate both
 * synchronous (SQLite-backed IssueStore) and asynchronous (DaemonBackedIssueStore)
 * implementations. Consumers depend on this interface rather than concrete classes.
 */
export interface IssueStoreReader {
  /** SQLite capability; readers without local SQL retain the full-list fallback. */
  listDashboardIssues?<T = unknown>(
    repo: string,
    limit: number,
    ttlMs?: number
  ): Promise<DashboardStoreList<T>>
  listDashboardPullRequests?<T = unknown>(
    repo: string,
    limit: number,
    ttlMs?: number
  ): Promise<DashboardStoreList<T>>
  listIssues<T = unknown>(repo: string, ttlMs?: number): Promise<T[]>
  listPullRequests<T = unknown>(repo: string, ttlMs?: number): Promise<T[]>
  getIssue<T = unknown>(repo: string, number: number): Promise<T | null>
  getPullRequest<T = unknown>(repo: string, number: number): Promise<T | null>
  /** CI status for a commit SHA (shape matches `upsertCiStatuses` records). */
  getCiStatus<T = unknown>(repo: string, sha: string): Promise<T | null>
  /** Workflow runs for a branch, or `null` when unavailable (matches sync IssueStore TTL semantics). */
  getCiBranchRuns<T = unknown>(repo: string, branch: string): Promise<T[] | null>
  /** Canonical PR review/comment summary for a branch head. */
  getPrBranchDetail<T = PrBranchDetail>(repo: string, branch: string): Promise<T | null>
  /** Cached comments for an issue, ordered by creation time. Returns null when not yet synced. */
  listIssueComments<T = unknown>(repo: string, issueNumber: number): Promise<T[] | null>
  /** Timestamp (ms) of the most recent comment on an issue, or null when not yet synced. */
  getLatestCommentAt(repo: string, issueNumber: number): Promise<number | null>
  /** Cached labels for a repo. Returns empty array when not yet synced. */
  listLabels<T = unknown>(repo: string, ttlMs?: number): Promise<T[]>
  /** Cached milestones for a repo. Returns empty array when not yet synced. */
  listMilestones<T = unknown>(repo: string, ttlMs?: number): Promise<T[]>
  /** Cached branch protection rules for a repo. Returns null when not yet synced. */
  getBranchProtection<T = unknown>(repo: string, branch: string): Promise<T | null>
  /** Get files edited during a specific session. */
  listSessionEdits<T = unknown>(projectKey: string, sessionId: string): Promise<T[]>
}

// ─── GitHubClient ────────────────────────────────────────────────────────────

/** Raw issue shape returned by GitHub list APIs. */
export interface GitHubIssueRecord {
  number: number
  title?: string
  state?: string
  labels?: unknown[]
  author?: unknown
  assignees?: unknown[]
  updatedAt?: string
  // REST equivalents
  updated_at?: string
  user?: unknown
}

/** Raw PR shape returned by GitHub list APIs. */
export interface GitHubPullRequestRecord {
  number: number
  title?: string
  state?: string
  headRefName?: string
  author?: unknown
  reviewDecision?: string
  statusCheckRollup?: GitHubStatusCheckRecord[]
  mergeable?: string
  requestedReviewers?: Array<{ login: string }>
  url?: string
  createdAt?: string
  updatedAt?: string
  // REST equivalents
  html_url?: string
  created_at?: string
  updated_at?: string
  user?: unknown
  head?: { ref: string }
}

/** Raw review shape returned by GitHub pull request review APIs. */
export interface GitHubReviewRecord {
  state: string
  user?: { login: string }
  body?: string
  submitted_at?: string
}

/** Raw comment shape returned by GitHub issue comment APIs. */
export interface GitHubCommentRecord {
  id: number
  body?: string
  author?: { login: string }
  createdAt?: string
  updatedAt?: string
  // REST equivalents
  created_at?: string
  updated_at?: string
  user?: { login: string }
}

/** Raw CI run shape returned by GitHub list APIs. */
export interface GitHubCiRunRecord {
  headSha: string
  databaseId: number
  status: string
  conclusion: string
  url: string
}

/** Individual status check entry from `statusCheckRollup`. */
export interface GitHubStatusCheckRecord {
  name?: string
  status?: string
  conclusion?: string
  startedAt?: string
  completedAt?: string
  detailsUrl?: string
}

/** Raw label shape returned by GitHub list APIs. */
export interface GitHubLabelRecord {
  name: string
  color?: string
  description?: string
}

/** Raw milestone shape returned by GitHub list APIs. */
export interface GitHubMilestoneRecord {
  number: number
  title: string
  description?: string
  state?: string
  dueOn?: string
  openIssues?: number
  closedIssues?: number
}

/** Branch protection rule shape returned by GitHub REST API. */
export interface GitHubBranchProtectionRecord {
  branch: string
  requiredReviews?: {
    requiredApprovingReviewCount: number
    dismissStaleReviews: boolean
    requireCodeOwnerReviews: boolean
  }
  requiredStatusChecks?: {
    strict: boolean
    contexts: string[]
  }
  enforceAdmins: boolean
  requiredLinearHistory: boolean
  allowForcePushes: boolean
  allowDeletions: boolean
}

/**
 * Abstraction over GitHub data fetching. Allows sync logic to be tested
 * without spawning real `gh` CLI processes.
 */
/**
 * Raw GitHub issue-event record returned by `/repos/{owner}/{repo}/issues/events`.
 * Shape matches the REST API payload; only the fields we persist or inspect
 * are declared. Consumers treat the full JSON as opaque via `payload_json`.
 */
export interface GitHubIssueEventRecord {
  id: number
  event: string
  created_at: string
  actor?: { login?: string } | null
  issue?: { number?: number } | null
}

export interface GitHubClient {
  /** When `state` is `"closed"`, implementations may only populate `number`. */
  listIssues(cwd: string, state: "open" | "closed"): Promise<GitHubIssueRecord[] | null>
  /** When `state` is `"closed"`, implementations may only populate `number`. */
  listPullRequests(cwd: string, state: "open" | "closed"): Promise<GitHubPullRequestRecord[] | null>
  listWorkflowRuns(cwd: string): Promise<GitHubCiRunRecord[] | null>
  /** Fetch comments for a single issue. Returns null on error. */
  listIssueComments(cwd: string, issueNumber: number): Promise<GitHubCommentRecord[] | null>
  /** Fetch reviews for a single pull request. Returns null on error. */
  listPullRequestReviews(cwd: string, prNumber: number): Promise<GitHubReviewRecord[] | null>
  /** List repo labels. Returns null on error. */
  listLabels(cwd: string): Promise<GitHubLabelRecord[] | null>
  /** List open milestones. Returns null on error. */
  listMilestones(cwd: string): Promise<GitHubMilestoneRecord[] | null>
  /** List recent workflow runs for a specific branch. Returns null on error. */
  listBranchWorkflowRuns(cwd: string, branch: string): Promise<GitHubCiRunRecord[] | null>
  /** Fetch branch protection rules for a branch. Returns null on error or insufficient permissions. */
  getBranchProtection(cwd: string, branch: string): Promise<GitHubBranchProtectionRecord | null>
  /**
   * List repo-wide issue events newer than `sinceIso` (ISO-8601 timestamp).
   * When `sinceIso` is null, returns the most recent page for backfill.
   * Returns null on API error — the sync path leaves the cursor unchanged.
   */
  listIssueEventsSince(
    repo: string,
    sinceIso: string | null
  ): Promise<GitHubIssueEventRecord[] | null>
}

// ─── Constants ──────────────────────────────────────────────────────────────

/** Default TTL for cached issues: 5 minutes (max GitHub cache TTL rule — no GitHub cache may exceed 300_000 ms) */
export const DEFAULT_TTL_MS = 5 * 60 * 1000

// ─── Store ──────────────────────────────────────────────────────────────────

export class IssueStore {
  get isNoOp(): boolean {
    return false
  }

  private db: Database
  readonly branchClaims: SessionBranchClaimStore
  readonly fileClaims: SessionFileClaimStore
  readonly editObservations: SessionEditObservationStore
  private _stmtListIssues!: Statement<{ data: string }>
  private _stmtDashboardIssues!: Statement<{ data: string }>
  private _stmtDashboardPrs!: Statement<{ data: string }>
  private _stmtGetIssue!: Statement<{ data: string }>
  private _stmtRemoveIssue!: Statement
  private _stmtListPullRequests!: Statement<{ data: string }>
  private _stmtGetPullRequest!: Statement<{ data: string }>
  private _stmtRemovePullRequest!: Statement
  private _stmtListIssueComments!: Statement<{ data: string }>
  private _stmtListAllCommentIds!: Statement<{ comment_id: number; issue_number: number }>
  private _stmtRecordSessionEdit!: Statement
  private _stmtListSessionEdits!: Statement<{ file_path: string; updated_at: number }>
  private _stmtListOtherSessionEditors!: Statement<{ session_id: string; updated_at: number }>
  private _stmtListOtherSessionEdits!: Statement<{
    session_id: string
    file_path: string
    updated_at: number
  }>

  constructor(dbPath?: string) {
    const path = dbPath ?? getDefaultDbPath()
    mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path)
    this.db.run("PRAGMA journal_mode=WAL")
    this.db.run("PRAGMA busy_timeout=5000")
    this.migrate()
    this.branchClaims = new SessionBranchClaimStore(this.db)
    this.fileClaims = new SessionFileClaimStore(this.db)
    this.editObservations = new SessionEditObservationStore(this.db)
    this._stmtDashboardIssues = this.db.prepare(dashboardListSql("issues"))
    this._stmtDashboardPrs = this.db.prepare(dashboardListSql("pull_requests"))
    this._stmtListIssues = this.db.prepare(
      "SELECT data FROM issues WHERE repo = ? AND synced_at > ?"
    )
    this._stmtGetIssue = this.db.prepare("SELECT data FROM issues WHERE repo = ? AND number = ?")
    this._stmtRemoveIssue = this.db.prepare("DELETE FROM issues WHERE repo = ? AND number = ?")
    this._stmtListPullRequests = this.db.prepare(
      "SELECT data FROM pull_requests WHERE repo = ? AND synced_at > ?"
    )
    this._stmtGetPullRequest = this.db.prepare(
      "SELECT data FROM pull_requests WHERE repo = ? AND number = ?"
    )
    this._stmtRemovePullRequest = this.db.prepare(
      "DELETE FROM pull_requests WHERE repo = ? AND number = ?"
    )
    this._stmtListIssueComments = this.db.prepare(
      "SELECT data FROM issue_comments WHERE repo = ? AND issue_number = ? ORDER BY comment_id ASC"
    )
    this._stmtListAllCommentIds = this.db.prepare(
      "SELECT comment_id, issue_number FROM issue_comments WHERE repo = ?"
    )
    this._stmtRecordSessionEdit = this.db.prepare(
      "INSERT INTO session_edits (project_key, session_id, file_path, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(project_key, session_id, file_path) DO UPDATE SET updated_at = MAX(session_edits.updated_at, excluded.updated_at)"
    )
    this._stmtListSessionEdits = this.db.prepare(
      "SELECT file_path, updated_at FROM session_edits WHERE project_key = ? AND session_id = ? ORDER BY updated_at ASC"
    )
    this._stmtListOtherSessionEditors = this.db.prepare(
      "SELECT session_id, updated_at FROM session_edits WHERE project_key = ? AND file_path = ? AND session_id != ? AND updated_at >= ? ORDER BY updated_at DESC"
    )
    this._stmtListOtherSessionEdits = this.db.prepare(
      "SELECT session_id, file_path, updated_at FROM session_edits WHERE project_key = ? AND session_id != ? AND updated_at >= ? ORDER BY updated_at DESC"
    )
  }

  private migrate(): void {
    this.db.exec(ISSUE_STORE_SCHEMA_SQL)
    this.db.exec("DELETE FROM sync_cursors WHERE kind = 'cwd'")
  }

  // ─── Sync snapshot (change-detection) ────────────────────────────────────

  /** Return { count, maxUpdatedAt } for cached issues in a repo (ignores TTL). */
  getIssueSnapshot(repo: string): { count: number; maxUpdatedAt: string | null } {
    const row = this.db
      .query(
        "SELECT COUNT(*) as cnt, MAX(json_extract(data, '$.updatedAt')) as maxUpdatedAt FROM issues WHERE repo = ?"
      )
      .get(repo) as { cnt: number; maxUpdatedAt: string | null }
    return { count: row.cnt, maxUpdatedAt: row.maxUpdatedAt }
  }

  /** Return { count, maxUpdatedAt } for cached PRs in a repo (ignores TTL). */
  getPullRequestSnapshot(repo: string): { count: number; maxUpdatedAt: string | null } {
    const row = this.db
      .query(
        "SELECT COUNT(*) as cnt, MAX(json_extract(data, '$.updatedAt')) as maxUpdatedAt FROM pull_requests WHERE repo = ?"
      )
      .get(repo) as { cnt: number; maxUpdatedAt: string | null }
    return { count: row.cnt, maxUpdatedAt: row.maxUpdatedAt }
  }

  /** Return stored data JSON for an entity, without parsing. */
  getIssueRaw(repo: string, number: number): string | null {
    const row = this._stmtGetIssue.get(repo, number)
    return row ? row.data : null
  }

  /** Return stored data JSON for a PR, without parsing. */
  getPullRequestRaw(repo: string, number: number): string | null {
    const row = this._stmtGetPullRequest.get(repo, number)
    return row ? row.data : null
  }

  /** Return count of cached labels for a repo (ignores TTL). */
  getLabelCount(repo: string): number {
    const row = this.db.query("SELECT COUNT(*) as cnt FROM labels WHERE repo = ?").get(repo) as {
      cnt: number
    }
    return row.cnt
  }

  /** Return count of cached milestones for a repo (ignores TTL). */
  getMilestoneCount(repo: string): number {
    const row = this.db
      .query("SELECT COUNT(*) as cnt FROM milestones WHERE repo = ?")
      .get(repo) as { cnt: number }
    return row.cnt
  }

  /** Return stored raw JSON for a CI status by SHA, without parsing. */
  getCiStatusRaw(repo: string, sha: string): string | null {
    const row = this.db
      .query("SELECT data FROM ci_status WHERE repo = ? AND sha = ?")
      .get(repo, sha) as { data: string } | null
    return row ? row.data : null
  }

  /** Return stored raw JSON for a label by name, without parsing. */
  getLabelRaw(repo: string, name: string): string | null {
    const row = this.db
      .query("SELECT data FROM labels WHERE repo = ? AND name = ?")
      .get(repo, name) as { data: string } | null
    return row ? row.data : null
  }

  /** Return stored raw JSON for a milestone by number, without parsing. */
  getMilestoneRaw(repo: string, number: number): string | null {
    const row = this.db
      .query("SELECT data FROM milestones WHERE repo = ? AND number = ?")
      .get(repo, number) as { data: string } | null
    return row ? row.data : null
  }

  /** Return stored raw JSON blob for CI branch runs, without parsing. */
  getCiBranchRunsRaw(repo: string, branch: string): string | null {
    const row = this.db
      .query("SELECT data FROM ci_branch_runs WHERE repo = ? AND branch = ?")
      .get(repo, branch) as { data: string } | null
    return row ? row.data : null
  }

  /** Return stored raw JSON for PR branch detail, without parsing. */
  getPrBranchDetailRaw(repo: string, branch: string): string | null {
    const row = this.db
      .query("SELECT data FROM pr_branch_detail WHERE repo = ? AND branch = ?")
      .get(repo, branch) as { data: string } | null
    return row ? row.data : null
  }

  /** Return stored raw JSON for branch protection, without parsing. */
  getBranchProtectionRaw(repo: string, branch: string): string | null {
    const row = this.db
      .query("SELECT data FROM branch_protection WHERE repo = ? AND branch = ?")
      .get(repo, branch) as { data: string } | null
    return row ? row.data : null
  }

  // ─── Read operations ────────────────────────────────────────────────────

  /** List cached issues for a repo. Returns only issues within TTL window. */
  listIssues<T = unknown>(repo: string, ttlMs = DEFAULT_TTL_MS): T[] {
    if (ttlMs <= 0) return [] // short-circuit: caller wants fresh data, skip query
    const rows = this._stmtListIssues.all(repo, Date.now() - ttlMs)
    return rows.map((r) => JSON.parse(r.data) as T)
  }

  /** Dashboard-only bounded reads; normalization predicates run before JSON decoding. */
  listDashboardIssues<T = unknown>(
    repo: string,
    limit: number,
    ttlMs = DEFAULT_TTL_MS
  ): DashboardStoreList<T> {
    return this.readDashboardList<T>("issues", this._stmtDashboardIssues, repo, limit, ttlMs)
  }

  listDashboardPullRequests<T = unknown>(
    repo: string,
    limit: number,
    ttlMs = DEFAULT_TTL_MS
  ): DashboardStoreList<T> {
    return this.readDashboardList<T>("pull_requests", this._stmtDashboardPrs, repo, limit, ttlMs)
  }

  private readDashboardList<T>(
    table: "issues" | "pull_requests",
    statement: Statement<{ data: string }>,
    repo: string,
    limit: number,
    ttlMs: number
  ): DashboardStoreList<T> {
    if (ttlMs <= 0) return { records: [], total: 0 }
    const cutoff = Date.now() - ttlMs
    return this.db.transaction(() => {
      const total =
        this.db
          .query<{ total: number }, [string, number]>(
            `SELECT COUNT(*) AS total FROM ${table} WHERE repo = ? AND synced_at > ?`
          )
          .get(repo, cutoff)?.total ?? 0
      const records = statement
        .all(repo, cutoff, dashboardListLimit(limit))
        .map((row) => JSON.parse(row.data) as T)
      return { records, total }
    })()
  }

  /** Get a single cached issue by repo and number. */
  getIssue<T = unknown>(repo: string, number: number): T | null {
    const row = this._stmtGetIssue.get(repo, number)
    return row ? (JSON.parse(row.data) as T) : null
  }

  // ─── Write operations ───────────────────────────────────────────────────

  /** Upsert issues from a successful gh call. Replaces existing data. */
  upsertIssues<T extends { number: number }>(repo: string, issues: T[]): void {
    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO issues (repo, number, data, synced_at) VALUES (?, ?, ?, ?)"
    )
    const now = Date.now()
    const tx = this.db.transaction(() => {
      for (const issue of issues) {
        stmt.run(repo, issue.number, JSON.stringify(issue), now)
      }
    })
    tx()
  }

  /** Remove a cached issue (e.g., after closing). */
  removeIssue(repo: string, number: number): void {
    this._stmtRemoveIssue.run(repo, number)
  }

  /** Remove multiple cached issues in a single batch DELETE. */
  removeIssues(repo: string, numbers: number[]): void {
    if (numbers.length === 0) return
    const placeholders = numbers.map(() => "?").join(",")
    this.db
      .query(`DELETE FROM issues WHERE repo = ? AND number IN (${placeholders})`)
      .run(repo, ...numbers)
  }

  /** Remove cached issues whose numbers are not in the given set (i.e., closed upstream). */
  removeClosedIssues(repo: string, openNumbers: Set<number>): number {
    if (openNumbers.size === 0) {
      const result = this.db.query("DELETE FROM issues WHERE repo = ?").run(repo)
      return result.changes
    }
    const placeholders = [...openNumbers].map(() => "?").join(",")
    const result = this.db
      .query(`DELETE FROM issues WHERE repo = ? AND number NOT IN (${placeholders})`)
      .run(repo, ...openNumbers)
    return result.changes
  }

  // ─── Pull request operations ──────────────────────────────────────────

  /** List cached PRs for a repo. Returns only PRs within TTL window. */
  listPullRequests<T = unknown>(repo: string, ttlMs = DEFAULT_TTL_MS): T[] {
    const rows = this._stmtListPullRequests.all(repo, Date.now() - ttlMs)
    return rows.map((r) => JSON.parse(r.data) as T)
  }

  /** Get a single cached PR by repo and number. */
  getPullRequest<T = unknown>(repo: string, number: number): T | null {
    const row = this._stmtGetPullRequest.get(repo, number)
    return row ? (JSON.parse(row.data) as T) : null
  }

  /** Upsert PRs from a successful gh call. Replaces existing data. */
  upsertPullRequests<T extends { number: number }>(repo: string, prs: T[]): void {
    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO pull_requests (repo, number, data, synced_at) VALUES (?, ?, ?, ?)"
    )
    const now = Date.now()
    const tx = this.db.transaction(() => {
      for (const pr of prs) {
        stmt.run(repo, pr.number, JSON.stringify(pr), now)
      }
    })
    tx()
  }

  /** Remove a cached PR (e.g., after merging). */
  removePullRequest(repo: string, number: number): void {
    this._stmtRemovePullRequest.run(repo, number)
  }

  /** Remove multiple cached PRs in a single batch DELETE. */
  removePullRequests(repo: string, numbers: number[]): void {
    if (numbers.length === 0) return
    const placeholders = numbers.map(() => "?").join(",")
    this.db
      .query(`DELETE FROM pull_requests WHERE repo = ? AND number IN (${placeholders})`)
      .run(repo, ...numbers)
  }

  /** Remove cached PRs whose numbers are not in the given set (i.e., closed/merged upstream). */
  removeClosedPullRequests(repo: string, openNumbers: Set<number>): number {
    if (openNumbers.size === 0) {
      const result = this.db.query("DELETE FROM pull_requests WHERE repo = ?").run(repo)
      return result.changes
    }
    const placeholders = [...openNumbers].map(() => "?").join(",")
    const result = this.db
      .query(`DELETE FROM pull_requests WHERE repo = ? AND number NOT IN (${placeholders})`)
      .run(repo, ...openNumbers)
    return result.changes
  }

  // ─── CI status operations ─────────────────────────────────────────────

  /** List cached CI statuses for a repo. Returns only entries within TTL window. */
  listCiStatuses<T = unknown>(repo: string, ttlMs = DEFAULT_TTL_MS): T[] {
    const cutoff = Date.now() - ttlMs
    const rows = this.db
      .query("SELECT data FROM ci_status WHERE repo = ? AND synced_at > ?")
      .all(repo, cutoff) as { data: string }[]
    return rows.map((r) => JSON.parse(r.data) as T)
  }

  /** Get CI status for a specific commit SHA. */
  getCiStatus<T = unknown>(repo: string, sha: string): T | null {
    const row = this.db
      .query("SELECT data FROM ci_status WHERE repo = ? AND sha = ?")
      .get(repo, sha) as { data: string } | null
    return row ? (JSON.parse(row.data) as T) : null
  }

  /** Upsert CI status records. Each record must have a `sha` field. */
  upsertCiStatuses<T extends { sha: string }>(repo: string, statuses: T[]): void {
    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO ci_status (repo, sha, data, synced_at) VALUES (?, ?, ?, ?)"
    )
    const now = Date.now()
    const tx = this.db.transaction(() => {
      for (const status of statuses) {
        stmt.run(repo, status.sha, JSON.stringify(status), now)
      }
    })
    tx()
  }

  /** Remove a CI status entry. */
  removeCiStatus(repo: string, sha: string): void {
    this.db.query("DELETE FROM ci_status WHERE repo = ? AND sha = ?").run(repo, sha)
  }

  // ─── CI branch runs ──────────────────────────────────────────────────

  /** Get cached CI runs for a specific branch. Returns null if no fresh data. */
  getCiBranchRuns<T = unknown>(repo: string, branch: string, ttlMs = DEFAULT_TTL_MS): T[] | null {
    const cutoff = Date.now() - ttlMs
    const row = this.db
      .query("SELECT data FROM ci_branch_runs WHERE repo = ? AND branch = ? AND synced_at > ?")
      .get(repo, branch, cutoff) as { data: string } | null
    if (!row) return null
    return JSON.parse(row.data) as T[]
  }

  /** Upsert CI runs for a branch. Stores the full array as a JSON blob. */
  upsertCiBranchRuns<T>(repo: string, branch: string, runs: T[]): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO ci_branch_runs (repo, branch, data, synced_at) VALUES (?, ?, ?, ?)"
      )
      .run(repo, branch, JSON.stringify(runs), Date.now())
  }

  // ─── PR branch detail ──────────────────────────────────────────────────

  /** Get cached PR detail for a specific branch. Returns null if no fresh data. */
  getPrBranchDetail<T = PrBranchDetail>(
    repo: string,
    branch: string,
    ttlMs = DEFAULT_TTL_MS
  ): T | null {
    const cutoff = Date.now() - ttlMs
    const row = this.db
      .query("SELECT data FROM pr_branch_detail WHERE repo = ? AND branch = ? AND synced_at > ?")
      .get(repo, branch, cutoff) as { data: string } | null
    if (!row) return null
    return JSON.parse(row.data) as T
  }

  /** Upsert PR detail for a branch (reviewDecision, commentCount, etc.). */
  upsertPrBranchDetail(repo: string, branch: string, detail: PrBranchDetail): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO pr_branch_detail (repo, branch, data, synced_at) VALUES (?, ?, ?, ?)"
      )
      .run(repo, branch, JSON.stringify(detail), Date.now())
  }

  // ─── Mutation queue ─────────────────────────────────────────────────────

  /** Queue a mutation for later replay when GitHub is unavailable. */
  queueMutation(repo: string, mutation: MutationPayload): void {
    this.db
      .query("INSERT INTO pending_mutations (repo, mutation, created_at) VALUES (?, ?, ?)")
      .run(repo, JSON.stringify(mutation), Date.now())
  }

  /** Get all pending mutations for a repo, ordered by creation time. */
  getPendingMutations(repo: string): PendingMutation[] {
    return this.db
      .query("SELECT * FROM pending_mutations WHERE repo = ? ORDER BY created_at")
      .all(repo) as PendingMutation[]
  }

  /** Persist the remaining action of a partially replayed mutation without changing queue order. */
  updatePendingMutation(id: number, remaining: MutationPayload): void {
    this.db
      .query("UPDATE pending_mutations SET mutation = ? WHERE id = ?")
      .run(JSON.stringify(remaining), id)
  }

  /** Mark a mutation as attempted (bump attempt count and timestamp). */
  markAttempted(id: number): void {
    this.db
      .query("UPDATE pending_mutations SET attempts = attempts + 1, last_attempt = ? WHERE id = ?")
      .run(Date.now(), id)
  }

  /** Remove a successfully replayed mutation. */
  removeMutation(id: number): void {
    this.db.query("DELETE FROM pending_mutations WHERE id = ?").run(id)
  }

  /** Count pending mutations for a repo. */
  pendingCount(repo: string): number {
    const row = this.db
      .query("SELECT COUNT(*) as cnt FROM pending_mutations WHERE repo = ?")
      .get(repo) as { cnt: number }
    return row.cnt
  }

  // ─── Issue comment operations ─────────────────────────────────────────

  /** List cached comments for an issue. Returns null if none have been synced yet. */
  listIssueComments<T = unknown>(repo: string, issueNumber: number): T[] | null {
    const rows = this._stmtListIssueComments.all(repo, issueNumber) as { data: string }[]
    if (rows.length === 0) return null
    return rows.map((r) => JSON.parse(r.data) as T)
  }

  /** List all cached comment IDs for a repo in a single query. */
  listAllIssueCommentIds(repo: string): Array<{ id: string; prNumber: number }> {
    const rows = this._stmtListAllCommentIds.all(repo) as {
      comment_id: number
      issue_number: number
    }[]
    return rows.map((r) => ({ id: String(r.comment_id), prNumber: r.issue_number }))
  }

  /** Timestamp (ms) of the most recent comment on an issue, or null when not yet synced. */
  getLatestCommentAt(repo: string, issueNumber: number): number | null {
    const row = this.db
      .query(
        "SELECT data FROM issue_comments WHERE repo = ? AND issue_number = ? ORDER BY comment_id DESC LIMIT 1"
      )
      .get(repo, issueNumber) as { data: string } | null
    if (!row) return null
    const comment = JSON.parse(row.data) as {
      createdAt?: string
      updatedAt?: string
      created_at?: string
      updated_at?: string
    }
    const ts =
      comment.updatedAt ?? comment.createdAt ?? comment.updated_at ?? comment.created_at ?? null
    return ts ? new Date(ts).getTime() : null
  }

  /** Upsert comments for an issue from a successful gh call. Replaces existing entries. */
  upsertIssueComments<T extends { id: number }>(
    repo: string,
    issueNumber: number,
    comments: T[]
  ): void {
    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO issue_comments (repo, issue_number, comment_id, data, synced_at) VALUES (?, ?, ?, ?, ?)"
    )
    const now = Date.now()
    const tx = this.db.transaction(() => {
      for (const comment of comments) {
        stmt.run(repo, issueNumber, comment.id, JSON.stringify(comment), now)
      }
    })
    tx()
  }

  /** Remove all cached comments for an issue (e.g., when the issue is closed). */
  removeIssueComments(repo: string, issueNumber: number): void {
    this.db
      .query("DELETE FROM issue_comments WHERE repo = ? AND issue_number = ?")
      .run(repo, issueNumber)
  }

  // ─── Label operations ─────────────────────────────────────────────────

  /** List cached labels for a repo. Returns only labels within TTL window. */
  listLabels<T = unknown>(repo: string, ttlMs = DEFAULT_TTL_MS): T[] {
    const cutoff = Date.now() - ttlMs
    const rows = this.db
      .query("SELECT data FROM labels WHERE repo = ? AND synced_at > ?")
      .all(repo, cutoff) as { data: string }[]
    return rows.map((r) => JSON.parse(r.data) as T)
  }

  /** Upsert labels from a successful gh call. Replaces existing data. */
  upsertLabels<T extends { name: string }>(repo: string, labels: T[]): void {
    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO labels (repo, name, data, synced_at) VALUES (?, ?, ?, ?)"
    )
    const now = Date.now()
    const tx = this.db.transaction(() => {
      for (const label of labels) {
        stmt.run(repo, label.name, JSON.stringify(label), now)
      }
    })
    tx()
  }

  /** Remove labels not present in the given set (deleted upstream). */
  removeStaleLabels(repo: string, currentNames: Set<string>): number {
    if (currentNames.size === 0) {
      const result = this.db.query("DELETE FROM labels WHERE repo = ?").run(repo)
      return result.changes
    }
    const placeholders = [...currentNames].map(() => "?").join(",")
    const result = this.db
      .query(`DELETE FROM labels WHERE repo = ? AND name NOT IN (${placeholders})`)
      .run(repo, ...currentNames)
    return result.changes
  }

  // ─── Milestone operations ──────────────────────────────────────────────

  /** List cached milestones for a repo. Returns only milestones within TTL window. */
  listMilestones<T = unknown>(repo: string, ttlMs = DEFAULT_TTL_MS): T[] {
    const cutoff = Date.now() - ttlMs
    const rows = this.db
      .query("SELECT data FROM milestones WHERE repo = ? AND synced_at > ?")
      .all(repo, cutoff) as { data: string }[]
    return rows.map((r) => JSON.parse(r.data) as T)
  }

  /** Upsert milestones from a successful gh call. Replaces existing data. */
  upsertMilestones<T extends { number: number }>(repo: string, milestones: T[]): void {
    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO milestones (repo, number, data, synced_at) VALUES (?, ?, ?, ?)"
    )
    const now = Date.now()
    const tx = this.db.transaction(() => {
      for (const milestone of milestones) {
        stmt.run(repo, milestone.number, JSON.stringify(milestone), now)
      }
    })
    tx()
  }

  /** Remove milestones not present in the given set (closed/deleted upstream). */
  removeStaleMilestones(repo: string, currentNumbers: Set<number>): number {
    if (currentNumbers.size === 0) {
      const result = this.db.query("DELETE FROM milestones WHERE repo = ?").run(repo)
      return result.changes
    }
    const placeholders = [...currentNumbers].map(() => "?").join(",")
    const result = this.db
      .query(`DELETE FROM milestones WHERE repo = ? AND number NOT IN (${placeholders})`)
      .run(repo, ...currentNumbers)
    return result.changes
  }

  // ─── Branch protection operations ──────────────────────────────────────

  /** Get cached branch protection rules for a branch. Returns null if no fresh data. */
  getBranchProtection<T = unknown>(repo: string, branch: string, ttlMs = DEFAULT_TTL_MS): T | null {
    const cutoff = Date.now() - ttlMs
    const row = this.db
      .query("SELECT data FROM branch_protection WHERE repo = ? AND branch = ? AND synced_at > ?")
      .get(repo, branch, cutoff) as { data: string } | null
    if (!row) return null
    return JSON.parse(row.data) as T
  }

  /** Upsert branch protection rules for a branch. */
  upsertBranchProtection<T>(repo: string, branch: string, rules: T): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO branch_protection (repo, branch, data, synced_at) VALUES (?, ?, ?, ?)"
      )
      .run(repo, branch, JSON.stringify(rules), Date.now())
  }

  /** Remove cached branch protection for a branch. */
  removeBranchProtection(repo: string, branch: string): void {
    this.db.query("DELETE FROM branch_protection WHERE repo = ? AND branch = ?").run(repo, branch)
  }

  // ─── Event-sourced sync (#521) ──────────────────────────────────────────

  /**
   * Append GitHub issue events to the local append-only log. Uses
   * `INSERT OR IGNORE` on the `(repo, event_id)` primary key so replaying the
   * same page across two overlapping `since=` windows is safe. Returns the
   * number of rows actually inserted (ignores don't count).
   */
  appendIssueEvents<
    T extends {
      id: number
      event: string
      created_at: string
      actor?: { login?: string } | null
      issue?: { number?: number } | null
    },
  >(repo: string, events: T[]): number {
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO issue_events (repo, event_id, issue_number, event_type, actor, created_at, payload_json, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    const now = Date.now()
    let inserted = 0
    const tx = this.db.transaction(() => {
      for (const ev of events) {
        const issueNumber = ev.issue?.number ?? null
        const actor = ev.actor?.login ?? null
        const result = stmt.run(
          repo,
          ev.id,
          issueNumber,
          ev.event,
          actor,
          ev.created_at,
          JSON.stringify(ev),
          now
        )
        if (result.changes > 0) inserted++
      }
    })
    tx()
    return inserted
  }

  /**
   * Read the latest `created_at` timestamp for stored events in a repo,
   * falling back to `null` when the log is empty. Used to advance the
   * event-sync cursor after a successful page fetch.
   */
  getLatestIssueEventTimestamp(repo: string): string | null {
    const row = this.db
      .query("SELECT MAX(created_at) as ts FROM issue_events WHERE repo = ?")
      .get(repo) as { ts: string | null } | undefined
    return row?.ts ?? null
  }

  /** List stored issue events for a repo, optionally scoped to a single issue. */
  listIssueEvents<T = unknown>(
    repo: string,
    opts?: { issueNumber?: number; limit?: number }
  ): Array<{
    eventId: number
    eventType: string
    createdAt: string
    actor: string | null
    payload: T
  }> {
    const issueNumber = opts?.issueNumber
    const limit = opts?.limit ?? 500
    const rows =
      typeof issueNumber === "number"
        ? (this.db
            .query(
              "SELECT event_id, event_type, created_at, actor, payload_json FROM issue_events WHERE repo = ? AND issue_number = ? ORDER BY created_at DESC LIMIT ?"
            )
            .all(repo, issueNumber, limit) as Array<{
            event_id: number
            event_type: string
            created_at: string
            actor: string | null
            payload_json: string
          }>)
        : (this.db
            .query(
              "SELECT event_id, event_type, created_at, actor, payload_json FROM issue_events WHERE repo = ? ORDER BY created_at DESC LIMIT ?"
            )
            .all(repo, limit) as Array<{
            event_id: number
            event_type: string
            created_at: string
            actor: string | null
            payload_json: string
          }>)
    return rows.map((r) => ({
      eventId: r.event_id,
      eventType: r.event_type,
      createdAt: r.created_at,
      actor: r.actor,
      payload: JSON.parse(r.payload_json) as T,
    }))
  }

  /** Read a per-repo sync cursor by kind (e.g. `issue_events`). Null when absent. */
  getSyncCursor(repo: string, kind: string): string | null {
    const row = this.db
      .query("SELECT value FROM sync_cursors WHERE repo = ? AND kind = ?")
      .get(repo, kind) as { value: string } | undefined
    return row?.value ?? null
  }

  /** Upsert a per-repo sync cursor. Stores `updated_at` for debugging/prune. */
  setSyncCursor(repo: string, kind: string, value: string): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO sync_cursors (repo, kind, value, updated_at) VALUES (?, ?, ?, ?)"
      )
      .run(repo, kind, value, Date.now())
  }

  /** Delete one per-repo sync cursor without clearing the repo's other cached state. */
  deleteSyncCursor(repo: string, kind: string): void {
    this.db.query("DELETE FROM sync_cursors WHERE repo = ? AND kind = ?").run(repo, kind)
  }

  /** Read cached HTTP response ETag and payload. */
  getHttpCache(repo: string, endpoint: string): { etag: string; data: string } | null {
    const row = this.db
      .query("SELECT etag, data FROM http_cache WHERE repo = ? AND endpoint = ?")
      .get(repo, endpoint) as { etag: string; data: string } | undefined
    return row ?? null
  }

  /** Upsert cached HTTP response ETag and payload. */
  setHttpCache(repo: string, endpoint: string, etag: string, data: string): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO http_cache (repo, endpoint, etag, data, updated_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(repo, endpoint, etag, data, Date.now())
  }

  // ─── Session edit tracking ─────────────────────────────────────────────

  /** Record an edit without letting delayed persistence replace a newer observation. */
  recordSessionEdit(
    projectKey: string,
    sessionId: string,
    filePath: string,
    updatedAt = Date.now()
  ): void {
    this._stmtRecordSessionEdit.run(projectKey, sessionId, filePath, updatedAt)
  }

  /** List all files edited during a specific session. */
  listSessionEdits(
    projectKey: string,
    sessionId: string
  ): { file_path: string; updated_at: number }[] {
    return this._stmtListSessionEdits.all(projectKey, sessionId)
  }

  /** Timestamp of this session's most recent recorded edit to `filePath`, or null. */
  getSessionEditAt(projectKey: string, sessionId: string, filePath: string): number | null {
    const row = this.db
      .query(
        "SELECT updated_at FROM session_edits WHERE project_key = ? AND session_id = ? AND file_path = ?"
      )
      .get(projectKey, sessionId, filePath) as { updated_at: number } | undefined
    return row?.updated_at ?? null
  }

  /** Sessions other than `sessionId` that touched `filePath` at or after `since`, newest first. */
  listOtherSessionEditors(
    projectKey: string,
    sessionId: string,
    filePath: string,
    since = 0
  ): { session_id: string; updated_at: number }[] {
    return this._stmtListOtherSessionEditors.all(projectKey, filePath, sessionId, since)
  }

  /** Files touched by sessions other than `sessionId` at or after `since`, newest first. */
  listOtherSessionEdits(
    projectKey: string,
    sessionId: string,
    since = 0
  ): { session_id: string; file_path: string; updated_at: number }[] {
    return this._stmtListOtherSessionEdits.all(projectKey, sessionId, since)
  }

  // ─── Session commit tracking ───────────────────────────────────────────

  /** Record the latest commit performed by a session within a project. */
  recordSessionCommit(projectKey: string, sessionId: string, committedAt = Date.now()): void {
    this.db
      .query(
        "INSERT INTO session_commits (project_key, session_id, last_commit_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(project_key, session_id) DO UPDATE SET last_commit_at = MAX(session_commits.last_commit_at, excluded.last_commit_at), updated_at = excluded.updated_at"
      )
      .run(projectKey, sessionId, committedAt, Date.now())
  }

  /** Return the latest commit timestamp for a project/session pair, or null when absent. */
  getLastSessionCommitAt(projectKey: string, sessionId: string): number | null {
    const row = this.db
      .query("SELECT last_commit_at FROM session_commits WHERE project_key = ? AND session_id = ?")
      .get(projectKey, sessionId) as { last_commit_at: number } | undefined
    return row?.last_commit_at ?? null
  }

  /** Return the full persisted commit-tracking row for debugging or tests. */
  getSessionCommitRecord(projectKey: string, sessionId: string): SessionCommitRecord | null {
    const row = this.db
      .query(
        "SELECT project_key, session_id, last_commit_at, updated_at FROM session_commits WHERE project_key = ? AND session_id = ?"
      )
      .get(projectKey, sessionId) as SessionCommitRecord | undefined
    return row ?? null
  }

  // ─── Cache management ───────────────────────────────────────────────────

  /** Clear all cached data (issues, PRs, CI, labels, milestones, branch protection, event log, sync cursors) for a repo. Preserves pending mutations. */
  clearCachedData(repo: string): void {
    this.db.query("DELETE FROM issues WHERE repo = ?").run(repo)
    this.db.query("DELETE FROM pull_requests WHERE repo = ?").run(repo)
    this.db.query("DELETE FROM ci_status WHERE repo = ?").run(repo)
    this.db.query("DELETE FROM ci_branch_runs WHERE repo = ?").run(repo)
    this.db.query("DELETE FROM pr_branch_detail WHERE repo = ?").run(repo)
    this.db.query("DELETE FROM issue_comments WHERE repo = ?").run(repo)
    this.db.query("DELETE FROM labels WHERE repo = ?").run(repo)
    this.db.query("DELETE FROM milestones WHERE repo = ?").run(repo)
    this.db.query("DELETE FROM branch_protection WHERE repo = ?").run(repo)
    this.db.query("DELETE FROM issue_events WHERE repo = ?").run(repo)
    this.db.query("DELETE FROM sync_cursors WHERE repo = ?").run(repo)
    this.db.query("DELETE FROM http_cache WHERE repo = ?").run(repo)
  }

  /** Clear ALL cached data across all repos. Preserves pending mutations. */
  clearAllCachedData(): void {
    this.db.query("DELETE FROM issues").run()
    this.db.query("DELETE FROM pull_requests").run()
    this.db.query("DELETE FROM ci_status").run()
    this.db.query("DELETE FROM ci_branch_runs").run()
    this.db.query("DELETE FROM pr_branch_detail").run()
    this.db.query("DELETE FROM issue_comments").run()
    this.db.query("DELETE FROM labels").run()
    this.db.query("DELETE FROM milestones").run()
    this.db.query("DELETE FROM branch_protection").run()
    this.db.query("DELETE FROM issue_events").run()
    this.db.query("DELETE FROM sync_cursors").run()
    this.db.query("DELETE FROM http_cache").run()
  }

  // ─── Retention ──────────────────────────────────────────────────────────

  /**
   * Bound the tables that only ever grow, then hand freed pages back to the
   * filesystem. Everything pruned here is either re-fetchable from GitHub
   * (event log, ETag cache, CI status) or session bookkeeping far older than
   * any window that reads it, so a prune can cost a refetch but never data.
   *
   * VACUUM needs the database to itself; when another process is mid-read it
   * fails with SQLITE_BUSY and is simply retried on the next pass.
   */
  maintain(now = Date.now()): IssueStoreMaintenanceResult {
    const r = ISSUE_STORE_RETENTION
    let deletedRows = 0
    const run = (sql: string, ...params: (string | number)[]) => {
      deletedRows += this.db.query(sql).run(...params).changes
    }
    this.db
      .transaction(() => {
        run(
          `DELETE FROM issue_events WHERE (repo, event_id) IN (
             SELECT repo, event_id FROM (
               SELECT repo, event_id,
                 ROW_NUMBER() OVER (PARTITION BY repo ORDER BY created_at DESC) AS rn
               FROM issue_events
             ) WHERE rn > ?
           )`,
          r.issueEventsPerRepo
        )
        run(
          `DELETE FROM issue_events WHERE (repo, event_id) NOT IN (
             SELECT repo, event_id FROM issue_events ORDER BY created_at DESC LIMIT ?
           )`,
          r.issueEventsTotal
        )
        run("DELETE FROM http_cache WHERE updated_at < ?", now - r.httpCacheMaxAgeMs)
        run(
          `DELETE FROM http_cache WHERE (repo, endpoint) NOT IN (
             SELECT repo, endpoint FROM http_cache ORDER BY updated_at DESC LIMIT ?
           )`,
          r.httpCacheRows
        )
        const staleBefore = now - r.staleRowMaxAgeMs
        run("DELETE FROM ci_status WHERE synced_at < ?", staleBefore)
        run("DELETE FROM session_edits WHERE updated_at < ?", staleBefore)
        run("DELETE FROM session_commits WHERE updated_at < ?", staleBefore)
        run("DELETE FROM session_branch_claims WHERE expires_at <= ?", now)
        run(
          "DELETE FROM session_edit_observations WHERE finished_at IS NOT NULL AND finished_at < ?",
          now - r.finishedObservationMaxAgeMs
        )
      })
      .immediate()

    const pragma = (name: string): number =>
      Number(Object.values(this.db.query(`PRAGMA ${name}`).get() ?? { v: 0 })[0] ?? 0)
    const pageSize = pragma("page_size")
    let vacuumed = false
    if (pragma("freelist_count") * pageSize >= r.vacuumMinFreeBytes) {
      try {
        this.db.exec("VACUUM")
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
        vacuumed = true
      } catch (err) {
        debugLog(`[swiz] IssueStore vacuum deferred: ${err}`)
      }
    }
    return { deletedRows, vacuumed, bytes: pragma("page_count") * pageSize }
  }

  // ─── Lifecycle ──────────────────────────────────────────────────────────

  close(): void {
    this.db.close()
  }

  /** Return an IssueStoreReader adapter wrapping this store's sync reads. */
  asReader(): IssueStoreReader {
    return {
      listDashboardIssues: <T = unknown>(repo: string, limit: number, ttlMs?: number) =>
        Promise.resolve(this.listDashboardIssues<T>(repo, limit, ttlMs)),
      listDashboardPullRequests: <T = unknown>(repo: string, limit: number, ttlMs?: number) =>
        Promise.resolve(this.listDashboardPullRequests<T>(repo, limit, ttlMs)),
      listIssues: <T = unknown>(repo: string, ttlMs?: number) =>
        Promise.resolve(this.listIssues<T>(repo, ttlMs)),
      listPullRequests: <T = unknown>(repo: string, ttlMs?: number) =>
        Promise.resolve(this.listPullRequests<T>(repo, ttlMs)),
      getIssue: <T = unknown>(repo: string, number: number) =>
        Promise.resolve(this.getIssue<T>(repo, number)),
      getPullRequest: <T = unknown>(repo: string, number: number) =>
        Promise.resolve(this.getPullRequest<T>(repo, number)),
      getCiStatus: <T = unknown>(repo: string, sha: string) =>
        Promise.resolve(this.getCiStatus<T>(repo, sha)),
      getCiBranchRuns: <T = unknown>(repo: string, branch: string) =>
        Promise.resolve(this.getCiBranchRuns<T>(repo, branch)),
      getPrBranchDetail: <T = PrBranchDetail>(repo: string, branch: string) =>
        Promise.resolve(this.getPrBranchDetail<T>(repo, branch)),
      listIssueComments: <T = unknown>(repo: string, issueNumber: number) =>
        Promise.resolve(this.listIssueComments<T>(repo, issueNumber)),
      getLatestCommentAt: (repo: string, issueNumber: number) =>
        Promise.resolve(this.getLatestCommentAt(repo, issueNumber)),
      listLabels: <T = unknown>(repo: string, ttlMs?: number) =>
        Promise.resolve(this.listLabels<T>(repo, ttlMs)),
      listMilestones: <T = unknown>(repo: string, ttlMs?: number) =>
        Promise.resolve(this.listMilestones<T>(repo, ttlMs)),
      getBranchProtection: <T = unknown>(repo: string, branch: string) =>
        Promise.resolve(this.getBranchProtection<T>(repo, branch)),
      listSessionEdits: <T = unknown>(projectKey: string, sessionId: string) =>
        Promise.resolve(this.listSessionEdits(projectKey, sessionId) as unknown as T[]),
    }
  }
}

// ─── Replay ─────────────────────────────────────────────────────────────────

export type { ReplayResult } from "./issue-store-replay.ts"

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
): Promise<import("./issue-store-replay.ts").ReplayResult> {
  // Implementation delegated to the dedicated replay module.
  // (Issue #378 extraction: keep this file focused on storage + readers.)
  const mod = await import("./issue-store-replay.ts")
  return await mod.replayPendingMutations(repo, cwd, store, concurrency, opts)
}

/**
 * Best-effort replay: resolve repo slug from cwd and drain pending mutations.
 * Catches all errors — never throws. Safe to call from any entry point.
 * Logs outcomes to stderr so failures are visible without blocking execution.
 *
 * Pass `capability` when the caller has already verified the repository, so the
 * replay path skips its own `gh`/`rev-parse`/remote probes.
 */
export async function tryReplayPendingMutations(
  cwd?: string,
  capability?: RepositoryCapability
): Promise<void> {
  // Implementation delegated to the dedicated replay module.
  const mod = await import("./issue-store-replay.ts")
  await mod.tryReplayPendingMutations(cwd, capability)
}

// ─── Upstream sync ──────────────────────────────────────────────────────────

export type { UpstreamSyncResult } from "./issue-store-sync.ts"

export async function syncUpstreamState(
  repo: string,
  cwd: string,
  opts?: { store?: IssueStore; client?: GitHubClient; signal?: AbortSignal }
): Promise<import("./issue-store-sync.ts").UpstreamSyncResult> {
  // Implementation delegated to the dedicated upstream-sync module.
  const mod = await import("./issue-store-sync.ts")
  return await mod.syncUpstreamState(repo, cwd, opts)
}

/** Detect GraphQL rate-limit errors in gh CLI stderr output. */
export function isGraphQLRateLimited(stderr: string): boolean {
  return isGraphQLRateLimitedImpl(stderr)
}

export function asRecord(value: unknown): Record<string, any> | null {
  return asRecordImpl(value)
}

/**
 * Map a `gh <entity> list` command to its REST API fallback.
 * Returns null if the command has no REST equivalent.
 *
 * Exported for unit testing.
 */
export function ghListToRestFallback(args: string[]): RestFallbackMapping | null {
  return ghListToRestFallbackImpl(args)
}

/**
 * Fetch a mapped gh list command via REST API.
 * Returns null if no REST mapping exists for the command or if REST fails.
 * Logs a descriptive message when no mapping is registered so the gap is observable.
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
  return await tryRestFallbackImpl<T>(args, cwd, store, stats, signal)
}

async function tryRestPrimary<T>(
  args: string[],
  cwd: string,
  restStats?: RestFallbackStats,
  signal?: AbortSignal
): Promise<{ ok: true; result: T } | { ok: false }> {
  if (ghListToRestFallback(args) === null) return { ok: false }
  const restResult = await tryRestFallback<T>(args, cwd, undefined, restStats, signal)
  if (restResult !== null) {
    debugLog(`[swiz] REST_PRIMARY for ${args.join(" ")}`)
    return { ok: true, result: restResult }
  }
  if (!signal?.aborted) {
    debugLog(`[swiz] REST_PRIMARY_FAILED for ${args.join(" ")}; falling back to gh`)
  }
  return { ok: false }
}

function buildEffectiveGhArgs(args: string[]): string[] {
  if (args[0] === "api" && !args.includes("--include") && !args.includes("-i")) {
    return ["api", "--include", ...args.slice(1)]
  }
  return args
}

function handleGhFetchFailure(
  args: string[],
  exitCode: number | null,
  stderr: string,
  signal?: AbortSignal
): null {
  if (!signal?.aborted) {
    debugLog(
      isGraphQLRateLimited(stderr)
        ? `[swiz] GRAPHQL_RATE_LIMITED for ${args.join(" ")}`
        : `[swiz] GH_FETCH_FAILED exit=${exitCode} for ${args.join(" ")}`
    )
  }
  return null
}

async function spawnGhJsonProcess(
  args: string[],
  cwd: string,
  signal?: AbortSignal
): Promise<{ stdout: string; effectiveArgs: string[] } | null> {
  if (signal?.aborted) return null
  await acquireGhSlot()
  if (signal?.aborted) return null
  const effectiveArgs = buildEffectiveGhArgs(args)
  const proc = Bun.spawn(["gh", ...effectiveArgs], {
    cwd,
    env: await githubEnvironment(effectiveArgs, cwd, process.env, signal),
    stdout: "pipe",
    stderr: "pipe",
    signal,
  })
  const { stdout, stderr } = await readGhResult(proc, effectiveArgs[0] === "api", signal)
  if (signal?.aborted || proc.exitCode !== 0) {
    return handleGhFetchFailure(args, proc.exitCode, stderr, signal)
  }
  return { stdout, effectiveArgs }
}

/** Run a gh subcommand and parse JSON output. Returns null on failure.
 *  Prefers REST API for mapped list commands and falls back to gh subcommands only when REST fails. */
export async function fetchGhJson<T>(
  args: string[],
  cwd: string,
  restStats?: RestFallbackStats,
  signal?: AbortSignal
): Promise<T | null> {
  if (signal?.aborted) return null
  const rest = await tryRestPrimary<T>(args, cwd, restStats, signal)
  if (rest.ok) return rest.result
  if (signal?.aborted) return null

  const spawned = await spawnGhJsonProcess(args, cwd, signal)
  if (!spawned) return null

  const output =
    spawned.effectiveArgs[0] === "api" ? observeGhApiIncludeOutput(spawned.stdout) : spawned.stdout
  try {
    return JSON.parse(output) as T
  } catch {
    return null
  }
}

// ─── GhCliGitHubClient (extracted to issue-store-gh-client.ts) ─────────────
export { GhCliGitHubClient } from "./issue-store-gh-client.ts"

// ─── Helpers ────────────────────────────────────────────────────────────────

function getDefaultDbPath(): string {
  const home = getHomeDirWithFallback("/tmp")
  return join(home, ".swiz", "issues.db")
}

/** Return the path to the shared IssueStore database file. */
export function getIssueStoreDbPath(): string {
  return getDefaultDbPath()
}

/** Get or create a shared IssueStore instance.
 *  Falls back to a no-op store if SQLite is unavailable (e.g. locked DB,
 *  missing directory, corrupted file). Callers' existing gh CLI fallbacks
 *  will kick in when the no-op store returns empty results. */
let sharedStore: IssueStore | null = null

export function getIssueStore(dbPath?: string): IssueStore {
  if (!sharedStore) {
    try {
      sharedStore = new IssueStore(dbPath)
    } catch (err) {
      debugLog(`[swiz] IssueStore init failed, using no-op fallback: ${err}`)
      sharedStore = createNoOpStore()
    }
  }
  return sharedStore
}

/**
 * Prune and compact the shared database shortly after startup and then hourly.
 * Keep SQLite's synchronous lock waits and vacuum off the daemon's HTTP thread.
 * Failures are logged and retried next pass.
 * Returns a stop function.
 */
export function startIssueStoreMaintenance(
  dbPath = getIssueStoreDbPath(),
  startupDelayMs = ISSUE_STORE_MAINTENANCE_STARTUP_DELAY_MS
): () => void {
  let worker: Worker | undefined
  const runMaintenance = () => {
    if (worker) return
    const active = new Worker(new URL("./issue-store-maintenance-worker.ts", import.meta.url), {
      name: "issue-store-maintenance",
      ref: false,
    })
    worker = active
    const finish = () => {
      if (worker !== active) return
      active.terminate()
      worker = undefined
    }
    active.onmessage = finish
    active.onerror = (event) => {
      debugLog(`[swiz] IssueStore maintenance worker failed: ${event.message}`)
      finish()
    }
    active.postMessage(dbPath)
  }
  const startup = setTimeout(runMaintenance, startupDelayMs)
  startup.unref()
  const interval = setInterval(runMaintenance, ISSUE_STORE_MAINTENANCE_INTERVAL_MS)
  interval.unref()
  return () => {
    clearTimeout(startup)
    clearInterval(interval)
  }
}

/** No-op IssueStore used when SQLite is unavailable. Returns empty results
 *  for all reads, causing callers to fall through to their existing async
 *  ghJsonViaDaemon / gh CLI fallback paths (which route through the daemon
 *  HTTP API automatically). Writes are silently dropped.
 *
 *  The IssueStore interface is synchronous, so the no-op proxy cannot make
 *  async daemon HTTP calls directly — instead it returns empty, and the
 *  callers' async fallback paths handle daemon routing.
 *
 *  Emits a one-time warning on first read and logs suppressed operation
 *  count on process exit for full observability. */
let noOpExitHandlerRegistered = false

const READ_SNAPSHOT_METHODS = new Set([
  "getIssueSnapshot",
  "getPullRequestSnapshot",
  "listDashboardIssues",
  "listDashboardPullRequests",
])

function createNoOpStore(): IssueStore {
  const noop = {} as IssueStore
  let warnedOnce = false
  let suppressedOps = 0
  const READ_LIST_METHODS = new Set(["listIssues", "listPullRequests", "listCiStatuses"])
  const READ_GET_METHODS = new Set([
    "getIssue",
    "getPullRequest",
    "getCiStatus",
    "getCiBranchRuns",
    "getPrBranchDetail",
    "getLastSessionCommitAt",
    "getSessionCommitRecord",
  ])

  const warnOnFirstRead = (method: string | symbol) => {
    if (!warnedOnce) {
      warnedOnce = true
      debugLog(
        `[swiz] IssueStore SQLite unavailable — ${String(method)}() returning empty; callers will use daemon/gh CLI fallback`
      )
    }
  }

  if (!noOpExitHandlerRegistered) {
    noOpExitHandlerRegistered = true
    process.on("exit", () => {
      if (suppressedOps > 0) {
        debugLog(`[swiz] IssueStore no-op: ${suppressedOps} operations suppressed during session`)
      }
    })
  }

  const handler: ProxyHandler<IssueStore> = {
    get(_target, prop) {
      if (prop === "isNoOp") return true
      if (prop === "close") return () => {}
      if (READ_SNAPSHOT_METHODS.has(prop as string)) {
        return (): ReturnType<IssueStore["getIssueSnapshot"]> | DashboardStoreList<unknown> => {
          suppressedOps++
          warnOnFirstRead(prop)
          if (prop === "listDashboardIssues" || prop === "listDashboardPullRequests")
            return { records: [], total: 0 }
          return { count: 0, maxUpdatedAt: null }
        }
      }
      // When SQLite is unavailable, callers may still go through the reader
      // abstraction (`getIssueStoreReader()` → `store.asReader()`).
      // Ensure `asReader()` returns an `IssueStoreReader` with empty responses.
      if (prop === "asReader") {
        return (): IssueStoreReader => ({
          listIssues: async <T = unknown>(_repo: string): Promise<T[]> => [],
          listPullRequests: async <T = unknown>(_repo: string): Promise<T[]> => [],
          getIssue: async <T = unknown>(_repo: string, _number: number): Promise<T | null> => null,
          getPullRequest: async <T = unknown>(_repo: string, _number: number): Promise<T | null> =>
            null,
          getCiStatus: async <T = unknown>(_repo: string, _sha: string): Promise<T | null> => null,
          getCiBranchRuns: async <T = unknown>(
            _repo: string,
            _branch: string
          ): Promise<T[] | null> => null,
          getPrBranchDetail: async <T = PrBranchDetail>(
            _repo: string,
            _branch: string
          ): Promise<T | null> => null,
          listIssueComments: async <T = unknown>(
            _repo: string,
            _issueNumber: number
          ): Promise<T[] | null> => null,
          getLatestCommentAt: async (_repo: string, _issueNumber: number): Promise<null> => null,
          listLabels: async <T = unknown>(_repo: string): Promise<T[]> => [],
          listMilestones: async <T = unknown>(_repo: string): Promise<T[]> => [],
          getBranchProtection: async <T = unknown>(
            _repo: string,
            _branch: string
          ): Promise<T | null> => null,
          listSessionEdits: async <T = unknown>(_projectKey: string, _sessionId: string) =>
            [] as T[],
        })
      }
      if (READ_LIST_METHODS.has(prop as string)) {
        return (..._args: unknown[]) => {
          suppressedOps++
          warnOnFirstRead(prop)
          return []
        }
      }
      if (READ_GET_METHODS.has(prop as string)) {
        return (..._args: unknown[]) => {
          suppressedOps++
          warnOnFirstRead(prop)
          return null
        }
      }
      if (prop === "pendingMutationCount" || prop === "removeClosedIssues") {
        return () => {
          suppressedOps++
          return 0
        }
      }
      if (prop === "drainPendingMutations") {
        return () => {
          suppressedOps++
          return []
        }
      }
      // Write methods are silent no-ops
      return (..._args: unknown[]) => {
        suppressedOps++
      }
    },
  }
  return new Proxy(noop, handler)
}

/** Reset the shared store (for testing). */
export function resetIssueStore(): void {
  sharedStore?.close()
  sharedStore = null
}

import {
  DaemonBackedIssueStore,
  getDaemonBackedStore,
  resetDaemonBackedStore,
} from "./issue-store-daemon.ts"

export { DaemonBackedIssueStore, getDaemonBackedStore, resetDaemonBackedStore }

/**
 * Factory: returns the best available IssueStoreReader.
 * Tries SQLite-backed IssueStore first (via asReader()), falls back to
 * DaemonBackedIssueStore if the SQLite store is a no-op.
 */
export function getIssueStoreReader(): IssueStoreReader {
  const store = getIssueStore()
  if (store.isNoOp) {
    return getDaemonBackedStore()
  }
  // If the store has data capacity (not no-op), use it
  const reader = store.asReader()
  return reader
}
