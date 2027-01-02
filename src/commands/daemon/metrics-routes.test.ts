import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { join } from "node:path"
import { observeGhResult } from "../../gh-response.ts"
import type { HookLogEntry } from "../../hook-log.ts"
import { withSandboxHome } from "../../utils/test-utils.ts"
import { RpcFailure } from "./cache/worker-rpc.ts"
import type { MetricsRoutesContext } from "./metrics-routes.ts"
import {
  CooldownRegistry,
  createMetrics,
  GhQueryCache,
  GitStateCache,
  HookEligibilityCache,
  ManifestCache,
  ProjectSettingsCache,
  recordDispatch,
  TranscriptIndexCache,
} from "./runtime-cache.ts"
import type { FileWatcherStatus } from "./worker-messages.ts"

const requestedLogLimits: number[] = []
const watcherEntries: FileWatcherStatus[] = [
  {
    path: "/repo/.git/",
    label: "git:repo",
    watching: true,
    watcherCount: 1,
    lastInvalidation: 1_000,
    invalidationCount: 2,
  },
]
const hookLogEntries: HookLogEntry[] = [
  {
    ts: "2026-07-30T00:00:00.000Z",
    event: "preToolUse",
    hookEventName: "PreToolUse",
    hook: "first.ts",
    status: "ok",
    durationMs: 1,
    exitCode: 0,
    kind: "dispatch",
    hookCount: 1,
  },
  {
    ts: "2026-07-30T00:00:01.000Z",
    event: "preToolUse",
    hookEventName: "PreToolUse",
    hook: "second.ts",
    status: "ok",
    durationMs: 2,
    exitCode: 0,
    kind: "dispatch",
    hookCount: 1,
  },
]

void mock.module("../../hook-log.ts", () => ({
  getHookLogMetrics: () => ({
    currentBytes: 1024,
    retainedRecords: 12,
    lastMaintenanceResult: "compacted",
  }),
  readHookLogs: async (limit: number) => {
    requestedLogLimits.push(limit)
    return hookLogEntries.map((entry) => ({ ...entry }))
  },
}))

void mock.module("../../gh-rate-limit.ts", () => ({
  getGhRateLimitStats: async () => ({ remaining: 4321, limit: 5000 }),
}))

let routes: typeof import("./metrics-routes.ts")

beforeAll(async () => {
  routes = await import("./metrics-routes.ts")
})

beforeEach(() => {
  requestedLogLimits.length = 0
})

function createContext(): MetricsRoutesContext {
  const projectSettingsCache = new ProjectSettingsCache()
  return {
    port: 7943,
    ghCache: new GhQueryCache(),
    transcriptIndex: new TranscriptIndexCache(),
    eligibilityCache: new HookEligibilityCache(),
    cooldownRegistry: new CooldownRegistry(),
    gitStateCache: new GitStateCache(),
    projectSettingsCache,
    manifestCache: new ManifestCache(projectSettingsCache),
    snapshots: { size: 3 },
    projectMetrics: new Map(),
    globalMetrics: createMetrics(),
    watchers: { status: async () => watcherEntries },
    sessionHistory: {
      providerIndex: { getMetrics: () => providerIndexMetrics },
      sessionData: {
        getReadStats: () => sessionReadStats,
        getMemoryStats: () => ({ entries: 2, estimatedBytes: 4096 }),
      },
    },
  }
}

const providerIndexMetrics = {
  hits: 19,
  misses: 1,
  coalesced: 4,
  invalidations: 2,
  staleRefreshes: 3,
  keys: 1,
  descriptors: 12,
}
const sessionReadStats = {
  hits: 40,
  appends: 1,
  coldRebuilds: 1,
  fallbackReads: 0,
  bodyBytesRead: 9090,
  summaryHits: 38,
  summaryMisses: 2,
}

// PROCESS_CONTRACT_TEST: independent CLI processes must claim one notice and
// report their own deadlines to a daemon with a different temporary directory.
const cli = join(import.meta.dir, "../../../index.ts")
const healthyMachine = join(import.meta.dir, "../../dispatch/fixtures/healthy-machine.ts")

async function runClient(port: number, args: string[]) {
  const cwd = process.env.HOME!
  const proc = Bun.spawn([process.execPath, "--preload", healthyMachine, ...args], {
    cwd,
    env: {
      HOME: cwd,
      TMPDIR: cwd,
      PATH: process.env.PATH,
      SWIZ_DIRECT: "1",
      SWIZ_NO_DAEMON: "",
      SWIZ_DAEMON_PORT: String(port),
      SWIZ_DAEMON_CIRCUIT: "0",
      SWIZ_CAPTURE_INCOMING: "0",
      AI_TEST_NO_BACKEND: "1",
    },
    stdin: new Blob([JSON.stringify({ cwd, _agent: "claude", session_id: crypto.randomUUID() })]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited
  expect(proc.exitCode, stderr).toBe(0)
  return stdout.trim()
}

describe("metrics routes", () => {
  test("counts both clients across restarts but shows one context notice across events", async () => {
    await withSandboxHome(async () => {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req, listener) {
          const url = new URL(req.url)
          if (url.pathname === "/dispatch") return new Response(null, { status: 504 })
          // Each scrape has fresh daemon state, as after a restart.
          return routes.handleMetricsRoute(url, { ...createContext(), port: listener.port! })
        },
      })
      try {
        const port = server.port!
        const full = join(import.meta.dir, "../dispatch.ts")
        const responses = await Promise.all([
          runClient(port, [cli, "dispatch", "postCompact", "PostCompact"]),
          runClient(port, [
            "-e",
            `import { dispatchCommand } from ${JSON.stringify(full)}
             await dispatchCommand.run(["userPromptSubmit", "UserPromptSubmit"])`,
          ]),
        ])
        const notices = responses.map((s) => JSON.parse(s).systemMessage).filter(Boolean)
        expect(notices).toEqual([expect.stringMatching(/^Swiz skipped context hooks.*8s.*$/)])
        const metrics = await (await fetch(new URL("/metrics", server.url))).json()
        expect(metrics.clientTimeouts).toEqual({ postCompact: 1, userPromptSubmit: 1 })
        expect(metrics.byEvent).toEqual({})
        const output = await runClient(port, [cli, "daemon", "status", "--port", String(port)])
        expect(output).toContain("Client timeouts by event (cumulative)")
        expect(output).toContain("  postCompact: 1")
        expect(output).toContain("  userPromptSubmit: 1")
        const other = await routes.handleMetricsRoute(server.url, {
          ...createContext(),
          port: port + 1,
        })
        expect((await other.json()).clientTimeouts).toEqual({})
      } finally {
        await server.stop(true)
      }
    })
  }, 15_000)

  test("returns global and per-project dispatch metrics", async () => {
    const ctx = createContext()
    const project = createMetrics()
    recordDispatch(ctx.globalMetrics, "stop", 20)
    recordDispatch(project, "preToolUse", 10)
    ctx.projectMetrics.set("/repo", project)

    const response = await routes.handleMetricsRoute(new URL("http://daemon/metrics"), ctx)
    const body = await response.json()

    expect(body.bunVersion).toBe(Bun.version)
    expect(body.totalDispatches).toBe(1)
    expect(body.projects["/repo"].totalDispatches).toBe(1)
    expect(body.caches.snapshots.size).toBe(3)
    expect(body.caches.codexPlanSync).toMatchObject({
      exactSnapshotSkips: expect.any(Number),
      samePlanSkips: expect.any(Number),
      applied: expect.any(Number),
      failed: expect.any(Number),
      totalDurationMs: expect.any(Number),
      maxDurationMs: expect.any(Number),
    })
    expect(body.caches.transcriptIndex).toMatchObject({
      appendedBytes: expect.any(Number),
      coldRebuilds: expect.any(Number),
      resets: expect.any(Number),
    })
    expect(body.hookLogs).toMatchObject({
      currentBytes: 1024,
      retainedRecords: 12,
      lastMaintenanceResult: "compacted",
    })
    expect(body.workerPool).toMatchObject({
      activeWorkers: 0,
      initialized: false,
      queueDepth: 0,
    })
    expect(body.byEvent.stop).toMatchObject({
      count: 1,
      p50Ms: 22.63,
      p95Ms: 22.63,
      p99Ms: 22.63,
      maxMs: 20,
      errorCount: 0,
      timeoutCount: 0,
    })
    expect(body.byEvent.stop.routes.unknown.count).toBe(1)
  })

  test("exposes dashboard history counters as aggregate numbers only (#809)", async () => {
    const body = await (
      await routes.handleMetricsRoute(new URL("http://daemon/metrics"), createContext())
    ).json()

    expect(body.caches.providerSessionIndex).toEqual(providerIndexMetrics)
    expect(body.caches.sessionHistory).toEqual({
      ...sessionReadStats,
      entries: 2,
      estimatedBytes: 4096,
    })
    // Content-free contract: every exposed value is a count or byte total, never a path or id.
    for (const block of [body.caches.providerSessionIndex, body.caches.sessionHistory]) {
      for (const value of Object.values(block)) expect(typeof value).toBe("number")
    }
  })

  test("returns an isolated project view and an empty fallback for unknown projects", async () => {
    const ctx = createContext()
    const project = createMetrics()
    recordDispatch(project, "preToolUse", 12)
    ctx.projectMetrics.set("/repo", project)

    const known = await (
      await routes.handleMetricsRoute(new URL("http://daemon/metrics?project=/repo"), ctx)
    ).json()
    const unknown = await (
      await routes.handleMetricsRoute(new URL("http://daemon/metrics?project=/missing"), ctx)
    ).json()

    expect(known).toMatchObject({ project: "/repo", totalDispatches: 1 })
    expect(known).not.toHaveProperty("clientTimeouts")
    expect(known.workerPool).toMatchObject({ initialized: false })
    expect(unknown).toMatchObject({ project: "/missing", totalDispatches: 0 })
  })

  test("reports cache and watcher status", async () => {
    const body = await (await routes.handleCacheStatus(createContext())).json()

    expect(body).toMatchObject({
      watchers: watcherEntries,
      watcherStatusError: null,
      snapshotCacheSize: 3,
      ghCacheSize: 0,
      eligibilityCacheSize: 0,
    })
  })

  test("exposes watcher registration in the metrics payload", async () => {
    // Watcher entries are the only evidence a project's git state is actually observed. They
    // were reachable solely via /cache/status, so checking /metrics and finding nothing looked
    // like "not watching" rather than "wrong endpoint" (#807).
    const body = await routes.handleMetricsRoute(new URL("http://daemon/metrics"), createContext())

    expect(await body.json()).toMatchObject({ watchers: watcherEntries, watcherStatusError: null })
  })

  for (const endpoint of ["metrics", "cache/status"] as const) {
    const read = (ctx: MetricsRoutesContext) =>
      endpoint === "metrics"
        ? routes.handleMetricsRoute(new URL("http://daemon/metrics"), ctx)
        : routes.handleCacheStatus(ctx)

    test(`${endpoint} waits for a delayed watcher sample`, async () => {
      const ctx = createContext()
      const reply = Promise.withResolvers<FileWatcherStatus[]>()
      ctx.watchers = { status: () => reply.promise }
      let settled = false
      const response = read(ctx).then((value) => {
        settled = true
        return value
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(settled).toBe(false)
      reply.resolve(watcherEntries)
      expect(await (await response).json()).toMatchObject({
        watchers: watcherEntries,
        watcherStatusError: null,
      })
    })

    for (const code of ["TIMEOUT", "WORKER_EXIT", "CLOSED", "CAPACITY"] as const) {
      test(`${endpoint} explicitly reports ${code} while retaining other metrics`, async () => {
        const ctx = createContext()
        ctx.watchers = {
          status: async () => {
            throw new RpcFailure(code)
          },
        }
        const response = await read(ctx)
        expect(response.status).toBe(200)
        const body = await response.json()
        expect(body).toMatchObject({ watchers: null, watcherStatusError: code })
        expect(endpoint === "metrics" ? body.caches.snapshots.size : body.snapshotCacheSize).toBe(3)
      })
    }
  }

  test("clamps hook-log limits and reverses entries for newest-first output", async () => {
    const low = await routes.handleHookLogs(new URL("http://daemon/hook-logs?limit=0"))
    const high = await routes.handleHookLogs(new URL("http://daemon/hook-logs?limit=999"))
    const defaults = await routes.handleHookLogs(new URL("http://daemon/hook-logs"))

    expect(requestedLogLimits).toEqual([1, 500, 200])
    expect((await low.json()).entries.map((entry: HookLogEntry) => entry.hook)).toEqual([
      "second.ts",
      "first.ts",
    ])
    expect(high.status).toBe(200)
    expect(defaults.status).toBe(200)
  })

  test("returns GitHub rate-limit statistics", async () => {
    expect(await routes.handleGhRateLimit().then((response) => response.json())).toEqual({
      remaining: 4321,
      limit: 5000,
      local: { limit: 100, windowMs: 60_000, used: 0, remaining: 100 },
    })
  })

  test("reports the active incident and retry time without spending another call", async () => {
    const before = Date.now()
    expect(() =>
      observeGhResult({ exitCode: 1, stderr: "gh: HTTP 429: Too Many Requests", stdout: "" })
    ).toThrow()
    const stats = await routes.handleGhRateLimit().then((response) => response.json())
    expect(stats.local).toMatchObject({ used: 0, remaining: 0, incident: { reason: "HTTP 429" } })
    expect(stats.local.incident.retryAt).toBeGreaterThanOrEqual(before + 60_000)
  })
})
