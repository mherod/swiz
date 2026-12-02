#!/usr/bin/env bun
/**
 * Compare an independent client heartbeat with the existing managed daemon.
 * Usage: bun scripts/debug-daemon-contention.ts [seconds:10..120]
 * Read-only: never starts a daemon or changes its configuration. Fixed localhost
 * routes print timing/counter metadata only, not complete metrics or hook payloads.
 */
const seconds = Number(process.argv[2] ?? 60)
if (!Number.isInteger(seconds) || seconds < 10 || seconds > 120) {
  console.error("Usage: bun scripts/debug-daemon-contention.ts [seconds:10..120]")
  process.exit(1)
}

const base = "http://127.0.0.1:7943"
const startedAt = new Date().toISOString()
const started = performance.now()
let lastTick = started
let clientMaxLagMs = 0
let probeMaxLagMs = 0
let ticks = 0
const timer = setInterval(() => {
  const now = performance.now()
  clientMaxLagMs = Math.max(clientMaxLagMs, now - lastTick - 100)
  probeMaxLagMs = Math.max(probeMaxLagMs, now - lastTick - 100)
  lastTick = now
  ticks++
}, 100)

async function runtime() {
  const response = await fetch(`${base}/metrics`, { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`Metrics HTTP ${response.status}`)
  const metrics = await response.json()
  return { uptimeMs: metrics.uptimeMs, runtime: metrics.runtime }
}

try {
  console.log(
    JSON.stringify({ phase: "before", startedAt, bun: Bun.version, ...(await runtime()) })
  )
  while (performance.now() - started < seconds * 1000) {
    const at = new Date().toISOString()
    const probe = performance.now()
    probeMaxLagMs = 0
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(3000) })
      const body = await response.text()
      console.log(
        JSON.stringify({
          at,
          healthMs: Math.round(performance.now() - probe),
          ok: response.ok && body.trim() === "ok",
          daemonPid: response.headers.get("x-swiz-daemon-pid"),
          clientMaxLagMs: Math.round(clientMaxLagMs),
          clientProbeLagMs: Math.round(Math.max(probeMaxLagMs, performance.now() - lastTick - 100)),
        })
      )
      if (!response.ok || body.trim() !== "ok") process.exitCode = 1
    } catch {
      console.log(
        JSON.stringify({
          at,
          healthMs: Math.round(performance.now() - probe),
          ok: false,
          clientMaxLagMs: Math.round(clientMaxLagMs),
          clientProbeLagMs: Math.round(Math.max(probeMaxLagMs, performance.now() - lastTick - 100)),
        })
      )
      process.exitCode = 1
    }
    await Bun.sleep(Math.min(1000, Math.max(0, seconds * 1000 - (performance.now() - started))))
  }
  console.log(
    JSON.stringify({
      phase: "after",
      elapsedMs: Math.round(performance.now() - started),
      clientMaxLagMs: Math.round(clientMaxLagMs),
      ticks,
      ...(await runtime()),
    })
  )
} finally {
  clearInterval(timer)
}
