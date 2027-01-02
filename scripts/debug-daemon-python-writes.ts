#!/usr/bin/env bun
/**
 * Run with bun scripts/debug-daemon-python-writes.ts. Exercise the real pre-edit
 * route on an ephemeral daemon. The Python is input to the detector only.
 * A separate process checks health, since a stalled JS thread cannot time itself out.
 */
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { HookLogEntry } from "../src/hook-log.ts"
import { defaultTrashPath } from "../src/session-data-delete.ts"

const aliases = [
  'p0 = "example.md"',
  "p1 = p0",
  ...Array.from({ length: 36 }, (_, i) => `p${i + 2} = p${i + 1} or p${i}`),
  'open(p37, "w")',
].join("\n")

function outcome(result: PromiseSettledResult<unknown>) {
  return result.status === "fulfilled" ? result.value : String(result.reason)
}

async function checkHealth(base: string, pid: number) {
  await Bun.sleep(100)
  const at = performance.now()
  const result = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1_000) })
  if ((await result.text()) !== "ok" || result.headers.get("x-swiz-daemon-pid") !== String(pid)) {
    throw new Error("Unexpected daemon health response")
  }
  return Math.round(performance.now() - at)
}

async function probe(base: string, pid: number, cwd: string, extension: string) {
  const file = join(cwd, `example.${extension}`)
  await Bun.write(file, "# example")
  const sessionId = crypto.randomUUID()
  const body = JSON.stringify({
    _agent: "claude",
    session_id: sessionId,
    cwd,
    tool_name: "Edit",
    tool_input: { file_path: file, old_string: "# example", new_string: aliases },
  })
  const start = performance.now()
  const response = fetch(`${base}/dispatch?event=preToolUse&hookEventName=PreToolUse`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(4_000),
  }).then(async (result) => {
    await result.json()
    if (!result.ok) throw new Error(`Dispatch HTTP ${result.status}`)
    return Math.round(performance.now() - start)
  })
  const [dispatch, heartbeat] = await Promise.allSettled([response, checkHealth(base, pid)])
  const receipt = dispatch.status === "fulfilled" ? await readReceipt(base, sessionId) : undefined
  console.log(
    JSON.stringify({
      extension,
      pid,
      dispatchMs: outcome(dispatch),
      healthMs: outcome(heartbeat),
      hook: receipt?.status ?? "missing",
    })
  )
  if (
    dispatch.status === "rejected" ||
    heartbeat.status === "rejected" ||
    receipt?.status !== "ok"
  ) {
    process.exitCode = 1
  }
}

async function readReceipt(base: string, sessionId: string) {
  // The daemon appends hook logs asynchronously after dispatch.
  const signal = AbortSignal.timeout(1_000)
  for (let i = 0; i < 10; i++) {
    const logs = await fetch(`${base}/api/hook-logs`, { signal })
    const { entries }: { entries: HookLogEntry[] } = await logs.json()
    const receipt = entries.find(
      (e) => e.sessionId === sessionId && e.hook === "pretooluse-scripted-source-edits"
    )
    if (receipt) return receipt
    await Bun.sleep(25)
  }
  return undefined
}

function startDaemon(cwd: string) {
  const entry = join(import.meta.dir, "..", "index.ts")
  return Bun.spawn([process.execPath, entry, "daemon", "--port", "0"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      TMPDIR: cwd,
      XDG_CONFIG_HOME: cwd,
      GH_CONFIG_DIR: cwd,
      SWIZ_DIRECT: "1",
      SWIZ_CAPTURE_INCOMING: "0",
      AI_TEST_NO_BACKEND: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
    killSignal: "SIGKILL",
  })
}

async function replay(child: ReturnType<typeof startDaemon>, cwd: string) {
  let log = ""
  for await (const chunk of child.stdout) {
    log += new TextDecoder().decode(chunk)
    const base = /Daemon listening on (http:\/\/127\.0\.0\.1:\d+)\//.exec(log)?.[1]
    if (!base) continue
    try {
      await probe(base, child.pid, cwd, "txt")
      await probe(base, child.pid, cwd, "py")
      return true
    } finally {
      child.kill()
    }
  }
  return false
}

const cwd = await mkdtemp(join(tmpdir(), "swiz-python-probe-"))
try {
  // Swiz skips repository hooks outside Git.
  await Bun.$`git init --quiet --initial-branch=main`
    .cwd(cwd)
    .env({ PATH: process.env.PATH, HOME: cwd })
  const child = startDaemon(cwd)
  try {
    const [started, stderr] = await Promise.all([
      replay(child, cwd),
      new Response(child.stderr).text(),
    ])
    if (!started) throw new Error(`Daemon failed to start: ${stderr}`)
  } finally {
    await child.exited
  }
} finally {
  if (!(await defaultTrashPath(cwd)))
    console.error(`Temporary diagnostic directory remains at ${cwd}`)
}
