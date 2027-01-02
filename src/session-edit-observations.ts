import { type Database, SQLiteError } from "bun:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { measureSynchronousWork } from "./synchronous-work-timing.ts"

export type FileSnapshot = Record<string, string | null>

export interface ObservationRetryOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

function isBusy(error: Error): boolean {
  return error instanceof SQLiteError && (error.errno & 255) === 5
}

/**
 * An observation still unfinished after this long belongs to a tool call whose
 * PostToolUse never arrived (skipped, crashed or cancelled). It must not keep
 * other sessions' edits "overlapping" forever. Tool calls run far shorter.
 */
export const STALE_OBSERVATION_MS = 30 * 60 * 1000
/** Unfinished observations older than this are discarded as leaked. */
const LEAKED_OBSERVATION_MS = 86_400_000

export interface EditObservation {
  project_key: string
  session_id: string
  tool_id: string
  started_at: number
  finished_at: number | null
  snapshot: string | null
  continuation: string | null
}

/** Content fingerprints only; never persist source contents or tool arguments. */
export class SessionEditObservationStore {
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS session_edit_observations (
      project_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      tool_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      snapshot TEXT,
      continuation TEXT,
      PRIMARY KEY (project_key, session_id, tool_id)
    )`)
    db.transaction(() => {
      const columns = db
        .query<{ name: string }, []>("PRAGMA table_info(session_edit_observations)")
        .all()
      if (!columns.some((column) => column.name === "continuation")) {
        db.exec("ALTER TABLE session_edit_observations ADD COLUMN continuation TEXT")
      }
    }).immediate()
  }

  /** Retry complete synchronous operations without blocking the daemon on another writer. */
  async retryBusy<T>(operation: () => T, options: ObservationRetryOptions = {}): Promise<T> {
    const deadline = performance.now() + (options.timeoutMs ?? 1_000)
    for (;;) {
      options.signal?.throwIfAborted()
      try {
        return measureSynchronousWork("edit observation storage", () => this.attempt(operation))
      } catch (error) {
        if (!(error instanceof Error) || !isBusy(error)) throw error
        if (performance.now() >= deadline) throw error
      }
      await delay(Math.min(20, Math.max(0, deadline - performance.now())), undefined, {
        signal: options.signal,
      }).catch((error) => {
        options.signal?.throwIfAborted()
        throw error
      })
      if (performance.now() >= deadline) throw new Error("Edit observation database remained busy")
    }
  }

  /** Include connection setup/restoration in the synchronous span, but never retry sleeps. */
  private attempt<T>(operation: () => T): T {
    const previous = this.db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!
    try {
      this.db.exec("PRAGMA busy_timeout = 0")
      return operation()
    } finally {
      // The connection is shared. Restore it before yielding to any other caller.
      this.db.exec(`PRAGMA busy_timeout = ${previous.timeout}`)
    }
  }

  begin(project: string, session: string, tool: string, now = Date.now()): boolean {
    return this.db
      .transaction(() => {
        this.db
          .query(`DELETE FROM session_edit_observations
        WHERE finished_at IS NULL AND started_at < ?`)
          .run(now - LEAKED_OBSERVATION_MS)
        this.db
          .query(`DELETE FROM session_edit_observations
        WHERE finished_at IS NOT NULL AND finished_at < ?
        AND NOT EXISTS (SELECT 1 FROM session_edit_observations WHERE finished_at IS NULL)`)
          .run(now - 86_400_000)
        return (
          this.db
            .query(`INSERT OR IGNORE INTO session_edit_observations
        (project_key, session_id, tool_id, started_at) VALUES (?, ?, ?, ?)`)
            .run(project, session, tool, now).changes > 0
        )
      })
      .immediate()
  }

  save(project: string, session: string, tool: string, snapshot: FileSnapshot): void {
    this.saveSerialized(
      project,
      session,
      tool,
      measureSynchronousWork("edit snapshot serialization", () => JSON.stringify(snapshot))
    )
  }

  async saveWithRetry(
    project: string,
    session: string,
    tool: string,
    snapshot: FileSnapshot,
    options: ObservationRetryOptions = {}
  ): Promise<void> {
    const serialized = measureSynchronousWork("edit snapshot serialization", () =>
      JSON.stringify(snapshot)
    )
    await this.retryBusy(() => this.saveSerialized(project, session, tool, serialized), options)
  }

  private saveSerialized(project: string, session: string, tool: string, snapshot: string): void {
    this.db
      .query(`UPDATE session_edit_observations SET snapshot = ?
      WHERE project_key = ? AND session_id = ? AND tool_id = ? AND finished_at IS NULL`)
      .run(snapshot, project, session, tool)
  }

  get(project: string, session: string, tool: string): EditObservation | null {
    return this.db
      .query<EditObservation, [string, string, string]>(
        "SELECT * FROM session_edit_observations WHERE project_key = ? AND session_id = ? AND tool_id = ?"
      )
      .get(project, session, tool)
  }

  cancel(project: string, session: string, tool: string): void {
    this.db
      .query(`DELETE FROM session_edit_observations
      WHERE project_key = ? AND session_id = ? AND tool_id = ? AND finished_at IS NULL`)
      .run(project, session, tool)
  }

  abandon(project: string, session: string, tool: string): void {
    this.db
      .query(`UPDATE session_edit_observations SET finished_at = ?, snapshot = NULL
      WHERE project_key = ? AND session_id = ? AND tool_id = ? AND finished_at IS NULL`)
      .run(Date.now(), project, session, tool)
  }

  pause(project: string, session: string, tool: string, continuation: string): void {
    this.db
      .query(`UPDATE session_edit_observations SET continuation = ?
      WHERE project_key = ? AND session_id = ? AND tool_id = ? AND finished_at IS NULL`)
      .run(continuation, project, session, tool)
  }

  pending(project: string, session: string, continuation: string): EditObservation | null {
    return this.db
      .query<EditObservation, [string, string, string]>(`SELECT * FROM session_edit_observations
      WHERE project_key = ? AND session_id = ? AND continuation = ? AND finished_at IS NULL
      ORDER BY started_at LIMIT 1`)
      .get(project, session, continuation)
  }

  /** Finish and attribute atomically, so a peer cannot start between overlap check and write. */
  finish(
    project: string,
    session: string,
    tool: string,
    after: FileSnapshot,
    now = Date.now()
  ): string[] | null {
    return this.db
      .transaction(() => {
        const observation = this.get(project, session, tool)
        if (!observation || observation.finished_at !== null) return []
        this.db
          .query(`UPDATE session_edit_observations SET finished_at = ?, snapshot = NULL
        WHERE project_key = ? AND session_id = ? AND tool_id = ?`)
          .run(now, project, session, tool)
        if (!observation.snapshot) return null
        const before = JSON.parse(observation.snapshot) as FileSnapshot
        const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
          (path) => (before[path] ?? null) !== (after[path] ?? null)
        )
        if (changed.length === 0) return []
        const overlap = this.db
          .query(`SELECT 1 FROM session_edit_observations
        WHERE project_key = ? AND session_id != ? AND started_at <= ?
        AND ((finished_at IS NULL AND started_at >= ?) OR finished_at >= ?) LIMIT 1`)
          .get(project, session, now, now - STALE_OBSERVATION_MS, observation.started_at)
        if (overlap) return null
        // A peer's explicit edit can arrive without a PreToolUse observation.
        // Its record outweighs our inferred change on that path during this call.
        const insert = this.db.query(`INSERT INTO session_edits
        (project_key, session_id, file_path, updated_at)
        SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (
          SELECT 1 FROM session_edits
          WHERE project_key = ?1 AND session_id != ?2 AND file_path = ?3
            AND updated_at BETWEEN ?5 AND ?4
        )
        ON CONFLICT(project_key, session_id, file_path) DO UPDATE SET
        updated_at = MAX(session_edits.updated_at, excluded.updated_at)`)
        return changed.filter(
          (path) => insert.run(project, session, path, now, observation.started_at).changes > 0
        )
      })
      .immediate()
  }
}
