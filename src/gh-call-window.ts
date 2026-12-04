import { Database } from "bun:sqlite"
import { AsyncLocalStorage } from "node:async_hooks"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { getHomeDirOrNull } from "./home.ts"

const MAX_CALLS = 100
const WINDOW_MS = 60_000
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
} {
  let used: number | null = null
  try {
    used =
      database()
        .query<{ count: number }, [number]>(
          "SELECT count(*) AS count FROM gh_calls WHERE started_at > ?"
        )
        .get(Date.now() - WINDOW_MS)?.count ?? null
  } catch {
    // Without shared state we cannot safely admit another subprocess.
  }
  return {
    limit: MAX_CALLS,
    windowMs: WINDOW_MS,
    used,
    remaining: used === null ? 0 : MAX_CALLS - used,
  }
}

/** Check before expensive setup or waiting on an upstream reset. This does not reserve a call. */
export function assertGhCallAvailable(): void {
  if (getGhCallWindowStats().remaining === 0) abortGhCall()
}

/** Reserve immediately before spawning gh. Writers across processes share the same transaction. */
export function reserveGhCall(): void {
  try {
    const db = database()
    const admitted = db
      .transaction(() => {
        const now = Date.now()
        db.query("DELETE FROM gh_calls WHERE started_at <= ?").run(now - WINDOW_MS)
        return db
          .query("INSERT INTO gh_calls SELECT ? WHERE (SELECT count(*) FROM gh_calls) < ?")
          .run(now, MAX_CALLS).changes
      })
      .immediate()
    if (admitted) return
  } catch {
    // A busy or unavailable store follows the same quiet abort path.
  }
  abortGhCall()
}

export function setGhCallWindowForTests(path?: string): void {
  store?.db.close()
  store = undefined
  testPath = path
}

// The sourced shell shim uses the same atomic reservation before invoking its gh command.
if (import.meta.main) {
  try {
    reserveGhCall()
  } catch {
    process.exitCode = GH_CALL_LIMIT_EXIT_CODE
  }
}
