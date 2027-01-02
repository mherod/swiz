import { realpathSync } from "node:fs"
import {
  BunComparisonCache,
  type BunComparisonStore,
  isBunPath,
} from "./cache/bun-comparison-cache.ts"
import { bunComparisonStore, type PrivateBunComparisons } from "./cache/bun-comparison-store.ts"

export const BUN_COMPARISON_ROUTE = "/git/bun-comparison"

/** A loopback response alone must never authorize a Git hook. The daemon publishes
 * the versions it actually compared and the client checks its own files against them. */
export class DaemonComparisonReader implements BunComparisonStore {
  constructor(
    private readonly store: PrivateBunComparisons,
    private readonly port?: number
  ) {}

  async read(
    key: string,
    left: string,
    right: string,
    signal: AbortSignal
  ): Promise<boolean | undefined> {
    const saved = await this.store.read(key)
    if (saved !== undefined) return saved
    try {
      const port = this.port ?? (await import("./daemon-admin.ts")).getDaemonPort()
      const response = await fetch(`http://127.0.0.1:${port}${BUN_COMPARISON_ROUTE}`, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([left, right]),
        signal: AbortSignal.any([signal, AbortSignal.timeout(500)]),
      })
      await response.body?.cancel()
      if (response.status === 204) return await this.store.read(key)
    } catch {
      signal.throwIfAborted()
    }
    // An absent, old or unresponsive daemon leaves the client to compare locally.
    return undefined
  }
}

const store = bunComparisonStore()
const local = new BunComparisonCache()
const daemon = new BunComparisonCache(store)
const client = store ? new BunComparisonCache(new DaemonComparisonReader(store)) : local

export async function identicalBunExecutables(
  left: string,
  right: string,
  signal?: AbortSignal
): Promise<boolean> {
  if (!isBunPath(right)) return false
  if (process.env.SWIZ_NO_DAEMON === "1") return local.get(left, right, signal)
  return (process.argv[2] === "daemon" ? daemon : client).get(left, right, signal)
}

function alternateBun(pair: unknown, executable: string): string | undefined {
  if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(isBunPath)) return
  // Git may have registered node_modules/.bin/bun or Homebrew's stable symlink.
  let index = pair.indexOf(executable)
  if (index < 0) {
    const runtime = realpathSync(executable)
    index = pair.findIndex((path) => realpathSync(path) === runtime)
  }
  return index < 0 ? undefined : pair[1 - index]
}

let activeRequests = 0

/** Only compare an executable named bun or bun.exe against this daemon's own runtime.
 * Callers cannot supply cache keys, comparison results or arbitrary pairs of files. */
export async function handleBunComparison(
  req: Request,
  cache = daemon,
  executable = process.execPath
): Promise<Response> {
  const length = Number(req.headers.get("content-length"))
  if (
    !(length > 0 && length <= 16384) ||
    req.headers.has("origin") ||
    req.headers.get("content-type") !== "application/json"
  )
    return new Response(null, { status: 400 })
  if (activeRequests >= 4) return new Response(null, { status: 503 })
  activeRequests++
  try {
    const other = alternateBun(await req.json().catch(() => null), executable)
    if (!other) return new Response(null, { status: 400 })
    await cache.get(executable, other, req.signal, { publish: true })
    return new Response(null, { status: 204 })
  } catch {
    return new Response(null, { status: 503 })
  } finally {
    activeRequests--
  }
}
