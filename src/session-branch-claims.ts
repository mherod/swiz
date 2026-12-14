import type { Database } from "bun:sqlite"

export const BRANCH_LEASE_MS = 30 * 60 * 1000

export interface SessionBranchClaim {
  checkout: string
  branch: string
  sessionId: string
  sessionCwd: string
  head: string
  /** Parent of the first contiguous commit verified for this owner. */
  base: string
  expiresAt: number
}

/** One current tip per physical checkout, independent of file reservations. */
export class SessionBranchClaimStore {
  constructor(private readonly db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS session_branch_claims (
      checkout TEXT PRIMARY KEY,
      branch TEXT NOT NULL,
      session_id TEXT NOT NULL,
      session_cwd TEXT NOT NULL,
      head TEXT NOT NULL,
      base TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`)
    // Local CLI processes can open this store while a daemon still has an earlier schema.
    db.transaction(() => {
      const columns = db
        .query<{ name: string }, []>("PRAGMA table_info(session_branch_claims)")
        .all()
      if (!columns.some((column) => column.name === "session_cwd"))
        db.exec("ALTER TABLE session_branch_claims ADD COLUMN session_cwd TEXT")
    }).immediate()
  }

  active(checkout: string, now = Date.now()): SessionBranchClaim | null {
    return this.db
      .query<SessionBranchClaim, [string, number, number]>(
        `SELECT checkout, branch, session_id AS sessionId, session_cwd AS sessionCwd,
                head, base, expires_at AS expiresAt FROM session_branch_claims
         WHERE checkout = ? AND expires_at > ? AND expires_at <= ? AND session_cwd IS NOT NULL`
      )
      .get(checkout, now, now + BRANCH_LEASE_MS)
  }

  /** Skip checkout and Git probes for sessions that have no live branch lease. */
  hasActiveLease(sessionId: string, now = Date.now()): boolean {
    return !!this.db
      .query(
        `SELECT 1 FROM session_branch_claims WHERE session_id = ? AND expires_at > ?
         AND expires_at <= ? AND session_cwd IS NOT NULL LIMIT 1`
      )
      .get(sessionId, now, now + BRANCH_LEASE_MS)
  }

  /** Only extend the precise lease verified before the Git probes. A concurrent
   * release, expiry or replacement must win, without changing the commit chain. */
  renew(claim: SessionBranchClaim, now = Date.now()): boolean {
    const { checkout, sessionId, branch, head, expiresAt } = claim
    const next = now + BRANCH_LEASE_MS
    if (expiresAt <= now || expiresAt >= next) return false
    return (
      this.db
        .query(
          `UPDATE session_branch_claims SET expires_at = ?
         WHERE checkout = ? AND session_id = ? AND branch = ? AND head = ? AND expires_at = ?`
        )
        .run(next, checkout, sessionId, branch, head, expiresAt).changes === 1
    )
  }

  recordCommit(
    commit: Omit<SessionBranchClaim, "base" | "expiresAt"> & { parent: string },
    now = Date.now()
  ): void {
    const { checkout, branch, sessionId, sessionCwd, head, parent } = commit
    this.db
      .transaction(() => {
        const prior = this.active(checkout, now)
        // Duplicate post-tool delivery must never transfer or extend a lease.
        if (prior?.head === head) return
        const continues =
          prior?.branch === branch && prior.sessionId === sessionId && prior.head === parent
        this.db
          .query(
            `INSERT OR REPLACE INTO session_branch_claims
           (checkout, branch, session_id, session_cwd, head, base, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            checkout,
            branch,
            sessionId,
            sessionCwd,
            head,
            continues ? prior.base : parent,
            now + BRANCH_LEASE_MS
          )
      })
      .immediate()
  }

  release(sessionId: string, checkout?: string): number {
    return this.db
      .query(
        "DELETE FROM session_branch_claims WHERE session_id = ? AND (? IS NULL OR checkout = ?)"
      )
      .run(sessionId, checkout ?? null, checkout ?? null).changes
  }
}
