/**
 * Metrics and observability route handlers for the daemon web server.
 * Extracted from web-server.ts (issue #685) to keep routing code focused.
 */
import { readClientTimeouts } from "../../dispatch/client-timeouts.ts"
import { readSharedDaemonCircuitState } from "../../dispatch/daemon-client.ts"
import { getWorkerPoolMetrics } from "../../dispatch/worker-pool.ts"
import { getGhCallWindowStats } from "../../gh-call-window.ts"
import { getGhRateLimitStats } from "../../gh-rate-limit.ts"
import { getHookLogMetrics, readHookLogs } from "../../hook-log.ts"
import { getCodexPlanSyncMetrics } from "../../tasks/codex-update-plan.ts"
import { getTurnsCacheStats } from "../../transcript-turns.ts"
import type { ProviderSessionIndex } from "./cache/provider-session-index.ts"
import type { FileWatcherRegistry } from "./cache/worker-file-watcher-registry.ts"
import { RpcFailure } from "./cache/worker-rpc.ts"
import type {
  CooldownRegistry,
  DaemonMetrics,
  GhQueryCache,
  GitStateCache,
  HookEligibilityCache,
  ManifestCache,
  ProjectSettingsCache,
  TranscriptIndexCache,
} from "./runtime-cache.ts"
import { createMetrics, serializeMetrics } from "./runtime-cache.ts"
import { getRuntimeTelemetry } from "./runtime-telemetry.ts"
import type { SessionDataCache } from "./session-data.ts"

export interface MetricsRoutesContext {
  port: number
  ghCache: GhQueryCache
  transcriptIndex: TranscriptIndexCache
  eligibilityCache: HookEligibilityCache
  cooldownRegistry: CooldownRegistry
  gitStateCache: GitStateCache
  projectSettingsCache: ProjectSettingsCache
  manifestCache: ManifestCache
  snapshots: { size: number }
  projectMetrics: Map<string, DaemonMetrics>
  globalMetrics: DaemonMetrics
  watchers: Pick<FileWatcherRegistry, "status">
  /** Dashboard history caches; their counters carry no paths, session ids or content (#809). */
  sessionHistory: {
    providerIndex: Pick<ProviderSessionIndex, "getMetrics">
    sessionData: Pick<SessionDataCache, "getReadStats" | "getMemoryStats">
  }
}

/** Keep unrelated metrics available when watcher IPC fails, without presenting stale health. */
async function readWatcherStatus(ctx: MetricsRoutesContext) {
  try {
    return { watchers: await ctx.watchers.status(), watcherStatusError: null }
  } catch (error) {
    return {
      watchers: null,
      watcherStatusError: error instanceof RpcFailure ? error.code : "UNAVAILABLE",
    }
  }
}

export async function handleMetricsRoute(url: URL, ctx: MetricsRoutesContext): Promise<Response> {
  const projectParam = url.searchParams.get("project")
  const cacheMetrics = {
    ghQuery: {
      size: ctx.ghCache.size,
      hits: ctx.ghCache.hits,
      misses: ctx.ghCache.misses,
      nativeReads: ctx.ghCache.nativeReads,
    },
    transcriptIndex: {
      size: ctx.transcriptIndex.size,
      hits: ctx.transcriptIndex.hits,
      misses: ctx.transcriptIndex.misses,
      appendedBytes: ctx.transcriptIndex.appendedBytes,
      coldRebuilds: ctx.transcriptIndex.coldRebuilds,
      resets: ctx.transcriptIndex.resets,
    },
    codexPlanSync: getCodexPlanSyncMetrics(),
    turnsCache: getTurnsCacheStats(),
    eligibility: { size: ctx.eligibilityCache.size },
    cooldown: { size: ctx.cooldownRegistry.size },
    gitState: { size: ctx.gitStateCache.size },
    projectSettings: { size: ctx.projectSettingsCache.size },
    manifest: { size: ctx.manifestCache.size },
    snapshots: { size: ctx.snapshots.size },
    providerSessionIndex: ctx.sessionHistory.providerIndex.getMetrics(),
    sessionHistory: {
      ...ctx.sessionHistory.sessionData.getReadStats(),
      ...ctx.sessionHistory.sessionData.getMemoryStats(),
    },
  }
  if (projectParam) {
    const pm = ctx.projectMetrics.get(projectParam)
    return Response.json({
      ...(pm ? serializeMetrics(pm) : serializeMetrics(createMetrics())),
      project: projectParam,
      caches: cacheMetrics,
      hookLogs: getHookLogMetrics(),
      workerPool: getWorkerPoolMetrics(),
    })
  }
  const projects: Record<string, ReturnType<typeof serializeMetrics>> = {}
  for (const [cwd, m] of ctx.projectMetrics) {
    projects[cwd] = serializeMetrics(m)
  }
  return Response.json({
    ...serializeMetrics(ctx.globalMetrics),
    bunVersion: Bun.version,
    projects,
    caches: cacheMetrics,
    hookLogs: getHookLogMetrics(),
    workerPool: getWorkerPoolMetrics(),
    // Event-loop lag and CPU share of the daemon thread: the difference between
    // "a hook is slow" and "everything waited because the thread was busy".
    runtime: getRuntimeTelemetry(),
    // The dispatch clients' shared breaker: how often it has opened and for how long in
    // total. While it is open, agent tool hooks from every session are let through unchecked.
    breaker: await readSharedDaemonCircuitState(),
    // Counts span daemon restarts. A client deadline can expire even when the
    // daemon considers that same dispatch successful.
    clientTimeouts: await readClientTimeouts(ctx.port),
    // Mirrored from /cache/status. Watcher registration is the only evidence that a project's
    // git state is actually being observed, and looking for it in /metrics — the obvious place —
    // and finding nothing reads as "not watching" rather than "wrong endpoint" (#807).
    ...(await readWatcherStatus(ctx)),
  })
}

export async function handleCacheStatus(ctx: MetricsRoutesContext): Promise<Response> {
  return Response.json({
    ...(await readWatcherStatus(ctx)),
    snapshotCacheSize: ctx.snapshots.size,
    ghCacheSize: ctx.ghCache.size,
    eligibilityCacheSize: ctx.eligibilityCache.size,
    transcriptIndexSize: ctx.transcriptIndex.size,
    cooldownRegistrySize: ctx.cooldownRegistry.size,
    gitStateCacheSize: ctx.gitStateCache.size,
    projectSettingsCacheSize: ctx.projectSettingsCache.size,
    manifestCacheSize: ctx.manifestCache.size,
  })
}

export async function handleHookLogs(url: URL): Promise<Response> {
  const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get("limit") ?? "200", 10)))
  const entries = await readHookLogs(limit)
  return Response.json({ entries: entries.reverse() })
}

export async function handleGhRateLimit(): Promise<Response> {
  const stats = await getGhRateLimitStats()
  return Response.json({ ...stats, local: getGhCallWindowStats() })
}
