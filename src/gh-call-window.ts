import { Database, SQLiteError } from "bun:sqlite"
import { AsyncLocalStorage } from "node:async_hooks"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { getHomeDirOrNull } from "./home.ts"

const MAX_CALLS = 100
const WINDOW_MS = 60_000
export const GITHUB_IDENTITY_TIMEOUT_REASON = "GitHub identity verification timeout"
export const GH_CALL_LIMIT_EXIT_CODE = 75 // EX_TEMPFAIL, for scripts that need to distinguish a skip.

/** A skipped operation. Keep it distinct from a failed GitHub request or an empty result. */
export class GhCallLimitReached extends Error {
  constructor() {
    super("GitHub CLI call limit reached")
  }
}

const operation = new AsyncLocalStorage<{ error?: GhCallLimitReached }>()

export function abortGhCall(): never {
  const error = new GhCallLimitReached()
  const scope = operation.getStore()
  if (scope) scope.error = error
  throw error
}

/** Preserve a throttle even when a hook handles ordinary GitHub errors with a fallback. */
export async function withGhCallLimit<T>(run: () => T | Promise<T>): Promise<T> {
  const scope: { error?: GhCallLimitReached } = {}
  return operation.run(scope, async () => {
    const result = await run()
    if (scope.error) throw scope.error
    return result
  })
}

let store: { path: string; db: Database } | undefined
let testPath: string | undefined

function database(): Database {
  const home = getHomeDirOrNull()
  if (!testPath && !home) throw new GhCallLimitReached()
  const path = testPath ?? join(home!, ".cache", "swiz", "gh-calls.db")
  if (store?.path === path) return store.db
  store?.db.close()
  store = undefined
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new Database(path)
  try {
    db.exec("PRAGMA busy_timeout = 100")
    db.exec("CREATE TABLE IF NOT EXISTS gh_calls (started_at INTEGER NOT NULL)")
    db.exec(`CREATE TABLE IF NOT EXISTS gh_incident (
      id INTEGER PRIMARY KEY CHECK (id = 1), last_failure INTEGER, retry_at INTEGER NOT NULL, reason TEXT
    )`)
    db.exec(
      "CREATE TABLE IF NOT EXISTS gh_advice_notice (session_hash TEXT PRIMARY KEY, reported_at INTEGER NOT NULL)"
    )
    db.exec(
      "CREATE TABLE IF NOT EXISTS gh_fetch_timeout (binding TEXT PRIMARY KEY, digest TEXT NOT NULL, expires INTEGER NOT NULL)"
    )
  } catch (error) {
    db.close()
    throw error
  }
  store = { path, db }
  return db
}

export function getGhCallWindowStats(): {
  limit: number
  windowMs: number
  used: number | null
  remaining: number
  incident?: { reason: string; retryAt: number }
} {
  let used: number | null = null
  let incident: { reason: string; retryAt: number } | undefined
  try {
    const db = database()
    const now = Date.now()
    incident =
      db
        .query<{ reason: string; retryAt: number }, [number]>(
          "SELECT reason, retry_at AS retryAt FROM gh_incident WHERE retry_at > ?"
        )
        .get(now) ?? undefined
    used =
      db
        .query<{ count: number }, [number]>(
          "SELECT count(*) AS count FROM gh_calls WHERE started_at > ?"
        )
        .get(now - WINDOW_MS)?.count ?? null
  } catch {
    // Without shared state we cannot safely admit another subprocess.
  }
  return {
    limit: MAX_CALLS,
    windowMs: WINDOW_MS,
    used,
    remaining: used === null || incident ? 0 : MAX_CALLS - used,
    ...(incident && { incident }),
  }
}

/** Share only the classification and timestamps; never persist command output or credentials. */
export function recordGhIncident(reason: string, immediate: boolean, retryAt = 0): boolean {
  try {
    const db = database()
    return db
      .transaction(() => {
        const now = Date.now()
        const previous = db
          .query<{ last_failure: number | null; retry_at: number }, []>(
            "SELECT last_failure, retry_at FROM gh_incident WHERE id = 1"
          )
          .get()
        const repeated = previous?.last_failure != null && previous.last_failure > now - WINDOW_MS
        const blocked = immediate || repeated || (previous?.retry_at ?? 0) > now
        const until = blocked ? Math.max(now + WINDOW_MS, retryAt, previous?.retry_at ?? 0) : 0
        db.query(
          "INSERT OR REPLACE INTO gh_incident (id, last_failure, retry_at, reason) VALUES (1, ?, ?, ?)"
        ).run(now, until, reason)
        return blocked
      })
      .immediate()
  } catch {
    return true
  }
}

/** Check before expensive setup or waiting on an upstream reset. This does not reserve a call. */
export function assertGhCallAvailable(): void {
  if (getGhCallWindowStats().remaining === 0) abortGhCall()
}

/** When the oldest call in a full window expires, or undefined if the window is not full. */
function nextSlotAt(now: number): number | undefined {
  try {
    const row = database()
      .query<{ count: number; oldest: number | null }, [number]>(
        "SELECT count(*) AS count, min(started_at) AS oldest FROM gh_calls WHERE started_at > ?"
      )
      .get(now - WINDOW_MS)
    return row && row.count >= MAX_CALLS && row.oldest !== null ? row.oldest + WINDOW_MS : undefined
  } catch {
    return undefined
  }
}

/** Explain a skipped command to the person who ran it, naming only a cause that still holds. */
export function ghCallLimitMessage(command: string): string {
  const now = Date.now()
  const retryIn = (at: number) => `Retry in ${Math.max(1, Math.ceil((at - now) / 1000))}s.`
  const stopped = `swiz ${command} stopped before finishing`
  const { incident } = getGhCallWindowStats()
  if (incident) {
    return `${stopped}: GitHub calls are paused (${incident.reason}). ${retryIn(incident.retryAt)}`
  }
  const slotAt = nextSlotAt(now)
  if (slotAt !== undefined) {
    return `${stopped}: swiz's shared limit of ${MAX_CALLS} GitHub calls per minute is used up. ${retryIn(slotAt)}`
  }
  // The window may have reopened since the throw, or GitHub's own quota may be spent.
  return `${stopped}: a GitHub call limit was reached. Retry in a minute; if it persists, check \`gh api rate_limit\`.`
}

export function githubVerificationCooldownMessage(
  operation: string,
  recovery = "Run swiz gh --identity to check the account when GitHub is available."
): string {
  const { incident, remaining } = getGhCallWindowStats()
  const retry = incident
    ? `after ${new Date(incident.retryAt).toISOString()}`
    : remaining === 0
      ? "when a slot in the 60-second window becomes available"
      : "when GitHub is available"
  return `${operation}: GitHub verification is unavailable; proceeding fail-open. Retry ${retry}. ${recovery}`
}

export type GhCallReservation =
  | string
  | {
      fetchCredentialBinding?: string
      /** Local CLI lookups (such as `gh auth token`) do not contact GitHub REST API. */
      allowDuringIncident?: boolean
    }

/** Reserve immediately before spawning gh. Writers across processes share the same transaction. */
export function reserveGhCall(target?: GhCallReservation): void {
  const fetchCredentialBinding =
    typeof target === "string" ? target : target?.fetchCredentialBinding
  const allowDuringIncident = typeof target === "object" && target?.allowDuringIncident === true
  try {
    const db = database()
    const admitted = db
      .transaction(() => {
        const now = Date.now()
        db.query("DELETE FROM gh_calls WHERE started_at <= ?").run(now - WINDOW_MS)
        if (allowDuringIncident) {
          return db
            .query("INSERT INTO gh_calls SELECT ? WHERE (SELECT count(*) FROM gh_calls) < ?")
            .run(now, MAX_CALLS).changes
        }
        return db
          .query(`INSERT INTO gh_calls SELECT ? WHERE (SELECT count(*) FROM gh_calls) < ?
            AND NOT EXISTS (SELECT 1 FROM gh_incident WHERE retry_at > ? AND
              (COALESCE(reason, '') != ? OR NOT EXISTS
              (SELECT 1 FROM gh_fetch_timeout WHERE binding = ? AND expires > ?)))`)
          .run(
            now,
            MAX_CALLS,
            now,
            GITHUB_IDENTITY_TIMEOUT_REASON,
            fetchCredentialBinding ?? null,
            now
          ).changes
      })
      .immediate()
    if (admitted) return
  } catch {
    // A busy or unavailable store follows the same quiet abort path.
  }
  abortGhCall()
}

/** A short-lived receipt lets Git's helper use the same named credential after a real fetch timeout. */
export function rememberFetchTimeout(binding: string, digest: string): void {
  const now = Date.now()
  const db = database()
  db.transaction(() => {
    db.query("DELETE FROM gh_fetch_timeout WHERE expires <= ?").run(now)
    db.query("INSERT OR REPLACE INTO gh_fetch_timeout VALUES (?, ?, ?)").run(
      binding,
      digest,
      now + WINDOW_MS
    )
  }).immediate()
}

export function fetchTimeoutDigest(binding: string): string | undefined {
  return database()
    .query<{ digest: string }, [string, number]>(
      "SELECT digest FROM gh_fetch_timeout WHERE binding = ? AND expires > ?"
    )
    .get(binding, Date.now())?.digest
}

export function forgetFetchTimeout(binding: string): void {
  database().query("DELETE FROM gh_fetch_timeout WHERE binding = ?").run(binding)
}

export function setGhCallWindowForTests(path?: string): void {
  store?.db.close()
  store = undefined
  testPath = path
}

/** Daemon workers and standalone Stop hooks share one notice per session and checkout. */
export function shouldAnnounceGithubDeferral(
  sessionId: string | undefined,
  cwd: string,
  deferred: boolean
): boolean {
  if (!sessionId) return deferred
  const key = Bun.hash(JSON.stringify([sessionId, cwd])).toString(16)
  try {
    const db = database()
    if (!deferred) {
      db.query("DELETE FROM gh_advice_notice WHERE session_hash = ?").run(key)
      return false
    }
    return db
      .transaction(() => {
        const now = Date.now()
        db.query("DELETE FROM gh_advice_notice WHERE reported_at < ?").run(now - 86_400_000)
        return (
          db.query("INSERT OR IGNORE INTO gh_advice_notice VALUES (?, ?)").run(key, now).changes > 0
        )
      })
      .immediate()
  } catch (error) {
    // SQLITE_BUSY means another writer prevented this claim. A later Stop
    // can still claim the notice if nobody else committed it.
    if (error instanceof SQLiteError && (error.errno & 255) === 5) return false
    return deferred
  }
}

// The sourced shell shim uses the same atomic reservation before invoking its gh command.
if (import.meta.main) {
  try {
    reserveGhCall()
  } catch {
    process.exitCode = GH_CALL_LIMIT_EXIT_CODE
  }
}
