import { stderrLog } from "../../debug.ts"
import { isLaunchAgentLoaded, launchAgentExists, SWIZ_DAEMON_LABEL } from "../../launch-agents.ts"
import type { SerializedEventMetrics } from "./runtime-cache.ts"

export const DAEMON_PORT = 7_943

/** Resolve the daemon port from `SWIZ_DAEMON_PORT` env var, falling back to {@link DAEMON_PORT}. */
export function getDaemonPort(): number {
  const raw = process.env.SWIZ_DAEMON_PORT
  if (!raw) return DAEMON_PORT
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DAEMON_PORT
}

function printClientTimeouts(timeouts?: Record<string, number> | null): void {
  if (timeouts === undefined) return // Older daemon.
  if (timeouts === null) {
    console.log("\nClient timeout counts unavailable")
    return
  }
  const counts = Object.entries(timeouts)
  console.log("\nClient timeouts by event (cumulative)")
  if (!counts.length) console.log("  None recorded")
  for (const [event, count] of counts) console.log(`  ${event}: ${count}`)
}

export async function fetchDaemonStatus(port: number): Promise<void> {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/metrics`, {
      signal: AbortSignal.timeout(3000),
    })
    if (!resp.ok) {
      stderrLog("daemon-status", `Daemon returned ${resp.status}`)
      process.exitCode = 1
      return
    }
    const data = (await resp.json()) as {
      bunVersion?: string
      uptimeHuman: string
      totalDispatches: number
      byEvent: Record<string, SerializedEventMetrics>
      clientTimeouts?: Record<string, number> | null
      projects?: Record<
        string,
        {
          uptimeHuman: string
          totalDispatches: number
          byEvent: Record<string, SerializedEventMetrics>
        }
      >
    }
    console.log(`Daemon uptime: ${data.uptimeHuman}`)
    console.log(`Daemon Bun: ${data.bunVersion ? `v${data.bunVersion}` : "unknown"}`)
    console.log(`Total dispatches: ${data.totalDispatches}`)
    const events = Object.entries(data.byEvent)
    if (events.length > 0) {
      console.log("\nDispatches by event:")
      for (const [event, m] of events.sort((a, b) => b[1].count - a[1].count)) {
        console.log(
          `  ${event}: ${m.count} ` +
            `(avg ${m.avgMs}ms, p50 ${m.p50Ms}ms, p95 ${m.p95Ms}ms, ` +
            `p99 ${m.p99Ms}ms, max ${m.maxMs}ms, errors ${m.errorCount}, ` +
            `timeouts ${m.timeoutCount})`
        )
        for (const [route, routeMetrics] of Object.entries(m.routes)) {
          console.log(
            `    ${route}: ${routeMetrics.count} ` +
              `(p50 ${routeMetrics.p50Ms}ms, p95 ${routeMetrics.p95Ms}ms, ` +
              `p99 ${routeMetrics.p99Ms}ms, max ${routeMetrics.maxMs}ms)`
          )
        }
      }
    }
    printClientTimeouts(data.clientTimeouts)
    if (data.projects) {
      const projectEntries = Object.entries(data.projects)
      if (projectEntries.length > 0) {
        console.log(`\nProjects: ${projectEntries.length}`)
        for (const [cwd, pm] of projectEntries) {
          console.log(`  ${cwd}: ${pm.totalDispatches} dispatches`)
        }
      }
    }
  } catch {
    stderrLog("daemon-status", `Daemon not reachable on port ${port}`)
    process.exitCode = 1
  }
}

export type DaemonStatus =
  | { installed: false; loaded: false; healthy: false }
  | { installed: true; loaded: false; healthy: false }
  | { installed: true; loaded: true; healthy: false }
  | { installed: true; loaded: true; healthy: true; bunVersion: string | null }

/**
 * Detect daemon readiness by checking three layers in order:
 * 1. Plist file exists on disk
 * 2. LaunchAgent is loaded in launchctl
 * 3. HTTP health endpoint responds
 *
 * Each check short-circuits — if the plist doesn't exist, we skip
 * the subprocess call to launchctl and the network fetch entirely.
 */
export async function getDaemonStatus(
  port: number = getDaemonPort(),
  healthTimeoutMs: number = 500
): Promise<DaemonStatus> {
  if (!(await launchAgentExists(SWIZ_DAEMON_LABEL))) {
    return { installed: false, loaded: false, healthy: false }
  }

  if (!(await isLaunchAgentLoaded(SWIZ_DAEMON_LABEL))) {
    return { installed: true, loaded: false, healthy: false }
  }

  try {
    const resp = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(healthTimeoutMs),
    })
    if (resp.ok) {
      return {
        installed: true,
        loaded: true,
        healthy: true,
        bunVersion: resp.headers.get("x-swiz-bun-version"),
      }
    }
  } catch {
    // Health check failed — daemon loaded but not responding
  }

  return { installed: true, loaded: true, healthy: false }
}

/**
 * Diagnostics can encounter a plist on a host without launchctl. An inspection
 * failure leaves the service state unknown. Cleanup still uses getDaemonStatus
 * directly so it cannot mistake an inspection failure for a stopped daemon.
 */
export async function probeDaemonStatus(
  port?: number,
  healthTimeoutMs?: number
): Promise<DaemonStatus | null> {
  return getDaemonStatus(port, healthTimeoutMs).catch(() => null)
}

/**
 * Fast-path check: is the daemon installed, loaded, and responding?
 * Use this to decide whether to attempt daemon dispatch or skip to local fallback.
 */
export async function isDaemonReady(
  port: number = getDaemonPort(),
  healthTimeoutMs: number = 500
): Promise<boolean> {
  const status = await probeDaemonStatus(port, healthTimeoutMs)
  return status?.healthy ?? false
}
