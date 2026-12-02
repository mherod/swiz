#!/usr/bin/env bun
/**
 * Measure real edit snapshots and concurrent local Git latency in one event loop.
 * Usage: bun scripts/debug-edit-snapshot-contention.ts <copies:1..4> <worktree> [...worktrees]
 * Run each concurrency level in a fresh process for comparable cold/warm rounds.
 * Reads worktrees only; prints counts/timings, never file contents or Git identity.
 * This isolated probe does not replace acceptance against the managed daemon.
 */
import { resolve } from "node:path"
import { getGitClient } from "../src/git/client.ts"
import { captureEditSnapshot, editSnapshotStats } from "../src/session-edit-snapshot.ts"

const copies = Number(process.argv[2])
const roots = process.argv.slice(3).map((path) => resolve(path))
if (!Number.isInteger(copies) || copies < 1 || copies > 4 || roots.length < 1 || roots.length > 4) {
  console.error(
    "Usage: bun scripts/debug-edit-snapshot-contention.ts <copies:1..4> <worktree> [...worktrees, max 4]"
  )
  process.exit(1)
}

for (let round = 0; round < 3; round++) {
  const started = performance.now()
  const cpu = process.cpuUsage()
  let lastTick = started
  let maxLagMs = 0
  let timerTicks = 0
  const timer = setInterval(() => {
    const now = performance.now()
    maxLagMs = Math.max(maxLagMs, now - lastTick - 10)
    lastTick = now
    timerTicks++
  }, 10)
  try {
    const snapshots = Promise.allSettled(
      roots.flatMap((cwd, root) =>
        Array.from({ length: copies }, async (_, copy) => {
          const at = performance.now()
          const snapshot = await captureEditSnapshot(cwd)
          return {
            root,
            copy,
            files: Object.keys(snapshot).length,
            ms: Math.round(performance.now() - at),
          }
        })
      )
    )
    const git = (async () => {
      const at = performance.now()
      const result = await getGitClient().run(["var", "GIT_COMMITTER_IDENT"], { cwd: roots[0]! })
      return { ms: Math.round(performance.now() - at), exitCode: result.exitCode }
    })()
    const [results, gitProbe] = await Promise.all([snapshots, git])
    await Bun.sleep(0)
    const used = process.cpuUsage(cpu)
    console.log(
      JSON.stringify({
        round,
        copies,
        roots,
        ms: Math.round(performance.now() - started),
        maxLagMs: Math.round(maxLagMs),
        timerTicks,
        cpuMs: Math.round((used.user + used.system) / 1000),
        git: gitProbe,
        stats: editSnapshotStats(),
        snapshots: results.map((result) =>
          result.status === "fulfilled"
            ? result.value
            : {
                error: result.reason instanceof Error ? result.reason.message : "Snapshot failed",
              }
        ),
      })
    )
    if (gitProbe.exitCode !== 0 || results.some((result) => result.status === "rejected"))
      process.exitCode = 1
  } finally {
    clearInterval(timer)
  }
}
