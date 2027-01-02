import { Database } from "bun:sqlite"
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { getHomeDirOrNull } from "../home.ts"
import { appendDispatchLogLine } from "./dispatch-log.ts"
import { DISPATCH_ROUTES } from "./routes.ts"

const NOTICE_INTERVAL_MS = 5 * 60_000

// The daemon may be hung, and launchd and its clients can have different TMPDIRs.
// Share only aggregate counts and the notice time, never payloads or project paths.
function databasePath(): string | null {
  const home = getHomeDirOrNull()
  return home ? join(home, ".cache", "swiz", "dispatch-timeouts.db") : null
}

export async function readClientTimeouts(port: number): Promise<Record<string, number> | null> {
  const path = databasePath()
  if (!path) return null
  try {
    if (!(await Bun.file(path).exists())) return {}
    using db = new Database(path, { readonly: true })
    const rows = db
      .query<{ event: string; count: number }, [number]>(
        "SELECT event, count FROM client_timeouts WHERE port = ? AND count > 0 ORDER BY event"
      )
      .all(port)
    return Object.fromEntries(rows.map(({ event, count }) => [event, count]))
  } catch {
    return null
  }
}

async function updateTimeoutStore(write: (db: Database) => boolean): Promise<boolean> {
  const path = databasePath()
  if (!path) return false
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    using db = new Database(path)
    db.exec("PRAGMA busy_timeout = 100")
    return db
      .transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS client_timeouts (
        port INTEGER, event TEXT, count INTEGER NOT NULL, PRIMARY KEY (port, event)
      )`)
        db.exec(
          "CREATE TABLE IF NOT EXISTS client_notices (port INTEGER PRIMARY KEY, notified_at INTEGER NOT NULL)"
        )
        return write(db)
      })
      .immediate()
  } catch {
    // A locked or unwritable cache must never change the timeout fallback.
    return false
  }
}

export async function recordClientTimeout(
  port: number,
  event: string,
  cwd: string,
  budgetMs: number
): Promise<void> {
  await appendDispatchLogLine(
    JSON.stringify({
      kind: "daemon-client-timeout",
      event,
      budgetMs,
      cwd,
      ts: new Date().toISOString(),
    })
  )
  const key = Object.hasOwn(DISPATCH_ROUTES, event) ? event : "unknown"
  await updateTimeoutStore((db) => {
    db.query(`INSERT INTO client_timeouts (port, event, count) VALUES (?, ?, 1)
      ON CONFLICT(port, event) DO UPDATE SET count = count + 1`).run(port, key)
    return true
  })
}

// Reserve the shared interval only once the native formatter has produced a
// visible notice. Each hook runs in a different process, even in one session.
export function claimTimeoutNotice(port: number): Promise<boolean> {
  return updateTimeoutStore((db) => {
    const now = Date.now()
    const result = db
      .query(`INSERT INTO client_notices (port, notified_at) VALUES (?, ?)
      ON CONFLICT(port) DO UPDATE SET notified_at = excluded.notified_at
      WHERE notified_at <= ? OR notified_at > ?`)
      .run(port, now, now - NOTICE_INTERVAL_MS, now)
    return result.changes === 1
  })
}
