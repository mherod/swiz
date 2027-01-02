#!/usr/bin/env bun

/**
 * bun scripts/bench-dispatch-client.ts [iterations]
 * Measure the linked client from spawn to exit without timing actual hook work.
 * Alternate cases and include a bare Bun launch to expose changes in host load.
 */
import { mkdtempDisposable } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
const message = "Synthetic benchmark response"
const cases = [
  "baseline",
  "import",
  "preToolUse/Read",
  "postToolUse/Read",
  "preToolUse/Bash",
  "postToolUse/Bash",
  "stop/Stop",
]

interface Sample {
  totalMs: number
  importMs?: number
  bootstrapMs?: number
  untilRequestMs?: number
  afterResponseMs?: number
  maxRssMiB?: number
}

function summarize(samples: Sample[]) {
  const entries = Object.keys(samples[0]!) as (keyof Sample)[]
  return Object.fromEntries(
    entries.map((key) => {
      const values = samples.map((sample) => sample[key]!).sort((a, b) => a - b)
      const percentile = (p: number) => Number(values[Math.ceil(p * values.length) - 1]!.toFixed(2))
      return [key, { p50: percentile(0.5), p95: percentile(0.95) }]
    })
  )
}

async function linkedCommand(): Promise<string> {
  const cmd = Bun.which("swiz")
  if (!cmd) throw new Error("Link swiz to this checkout first.")
  const [exe, entry] = await Promise.all([
    Bun.file(cmd).stat(),
    Bun.file(join(root, "index.ts")).stat(),
  ])
  if (exe.ino !== entry.ino || exe.dev !== entry.dev)
    throw new Error("The linked swiz command points to another checkout.")
  return cmd
}

interface Receipt {
  at: number
  sent: number
  bootstrap?: number
  version: string | null
}

function loopback() {
  let receipt: Receipt | null = null
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const at = performance.now()
      const data = await request.json()
      if (data.session_id !== "swiz-profile-only") return new Response(null, { status: 400 })
      const version = request.headers.get("x-swiz-dispatch-output")
      receipt = {
        at,
        bootstrap: data._swizTiming?.cliBootstrapMs,
        version,
        sent: performance.now(),
      }
      return Response.json(
        { systemMessage: message },
        { headers: version === "agent-v1" ? { "x-swiz-dispatch-output": version } : {} }
      )
    },
  })
  return {
    server,
    take(name: string, out: string) {
      const last = receipt
      receipt = null
      if (!last || JSON.parse(out).systemMessage !== message)
        throw new Error(`Missing daemon round trip for ${name}`)
      if (last.version === "agent-v1" && !Number.isFinite(last.bootstrap))
        throw new Error(`Missing bootstrap timing for ${name}`)
      return last
    },
  }
}

async function setup(cwd: string, port: number) {
  const command = await linkedCommand()
  const fixtures = new Map<string, object>()
  for (const [tool, suffix] of [
    ["Read", ".read"],
    ["Bash", ""],
  ] as const) {
    const file = join(import.meta.dir, `bench-dispatch-latency${suffix}.fixture.json`)
    fixtures.set(tool, await Bun.file(file).json())
  }
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    TMPDIR: cwd,
    XDG_CONFIG_HOME: cwd,
    GH_CONFIG_DIR: cwd,
    SWIZ_PLUGIN: "1",
    SWIZ_DAEMON_PORT: String(port),
    SWIZ_CAPTURE_INCOMING: "0",
    AI_TEST_NO_BACKEND: "1",
  }
  return { cwd, env, command, fixtures }
}

function invocation(name: string, config: Awaited<ReturnType<typeof setup>>) {
  const { cwd, command, fixtures } = config
  const [event = "", tool] = name.split("/")
  const native = event[0]!.toUpperCase() + event.slice(1)
  const body = new TextEncoder().encode(
    JSON.stringify({
      ...(tool && fixtures.get(tool)),
      cwd,
      hook_event_name: native,
      session_id: "swiz-profile-only",
      turn_id: "example-turn",
      tool_use_id: "example-tool",
      ...(event === "postToolUse" && { tool_response: { stdout: "", stderr: "", exit_code: 0 } }),
      ...(event === "stop" && { stop_hook_active: false, transcript_path: "" }),
    })
  )
  const bootstrap = JSON.stringify(join(root, "src/commands/dispatch-bootstrap.ts"))
  const code =
    name === "baseline"
      ? "console.log(performance.now())"
      : `const start=performance.now();await import(${bootstrap});console.log(performance.now()-start)`
  const args = tool
    ? [command, "dispatch", "--agent", "codex", event, native]
    : [process.execPath, "-e", code]
  return { args, body, tool }
}

async function measure(
  name: string,
  config: Awaited<ReturnType<typeof setup>>,
  take: ReturnType<typeof loopback>["take"]
): Promise<Sample> {
  const { cwd, env } = config
  const { args, body, tool } = invocation(name, config)
  const start = performance.now()
  const proc = Bun.spawn(args, {
    cwd,
    env,
    stdin: tool ? body : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  const exit = await proc.exited
  const end = performance.now()
  if (exit !== 0 || err) throw new Error(`${name} failed (${exit}): ${err}`)
  const totalMs = end - start
  if (!tool) return name === "baseline" ? { totalMs } : { totalMs, importMs: Number(out) }
  const receipt = take(name, out)
  return {
    totalMs,
    ...(receipt.bootstrap !== undefined && { bootstrapMs: receipt.bootstrap }),
    untilRequestMs: receipt.at - start,
    afterResponseMs: end - receipt.sent,
    maxRssMiB: (proc.resourceUsage()?.maxRSS ?? 0) / 1_048_576,
  }
}

async function main() {
  const iterations = Number(process.argv[2] ?? 60)
  if (!Number.isInteger(iterations) || iterations < 1) throw new Error("Expected a positive count")
  await using home = await mkdtempDisposable(join(tmpdir(), "swiz-dispatch-cost-"))
  const { server, take } = loopback()
  try {
    const config = await setup(home.path, server.port!)
    const rows: Record<string, Sample[]> = Object.fromEntries(cases.map((name) => [name, []]))
    for (let round = -3; round < iterations; round++) {
      for (let i = 0; i < cases.length; i++) {
        const name = cases[(i + round + cases.length) % cases.length]!
        const sample = await measure(name, config, take)
        if (round >= 0) rows[name]!.push(sample)
      }
    }
    const results = Object.fromEntries(cases.map((name) => [name, summarize(rows[name]!)]))
    console.log(JSON.stringify({ bun: Bun.version, iterations, results }, null, 2))
  } finally {
    await server.stop(true)
  }
}

await main()
