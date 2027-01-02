import { describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { projectKeyFromCwd } from "../project-key.ts"
import { useTempDir } from "../utils/test-utils.ts"

// PROCESS_CONTRACT_TEST: a real fresh CLI process must stay thin until exit, including after HTTP.
const temp = useTempDir("swiz-dispatch-client-")
const index = join(import.meta.dir, "../../index.ts")
const header = "x-swiz-dispatch-output"
const message = "Dispatch completed"

async function dispatch(event: string, tool: string, version?: string) {
  const cwd = await temp.create()
  if (event === "preCommit") {
    const dir = join(cwd, ".claude", "projects", projectKeyFromCwd(cwd))
    await mkdir(dir, { recursive: true })
    await Bun.write(join(dir, "client-session.jsonl"), "{}\n")
  }
  const preload = join(cwd, "modules.ts")
  await Bun.write(
    preload,
    `process.on("exit", () => {
      const files = Object.keys(require.cache)
      process.stderr.write(JSON.stringify(files))
    })`
  )
  const requests: (string | null)[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json()
      if (
        body.session_id !== "client-session" ||
        body._agent !== "codex" ||
        !Number.isFinite(body._swizTiming?.cliBootstrapMs)
      )
        return new Response("Missing caller metadata", { status: 400 })
      requests.push(req.headers.get(header))
      const legacy = { systemMessage: message, suppressOutput: true, hookExecutions: [] }
      return Response.json(version === "agent-v1" ? { systemMessage: message } : legacy, {
        headers: version ? { [header]: version } : {},
      })
    },
  })
  try {
    const native = event[0]!.toUpperCase() + event.slice(1)
    const payload = {
      session_id: event === "preCommit" ? undefined : "client-session",
      turn_id: "turn",
      tool_use_id: "tool",
      cwd,
      hook_event_name: native,
      ...(tool && { tool_name: tool, tool_input: { command: "git status --short" } }),
      ...(event === "postToolUse" && { tool_response: { stdout: "ok" } }),
    }
    const proc = Bun.spawn(
      [
        process.execPath,
        "--preload",
        preload,
        index,
        "dispatch",
        "--agent",
        "codex",
        event,
        native,
      ],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: cwd,
          TMPDIR: cwd,
          XDG_CONFIG_HOME: cwd,
          GH_CONFIG_DIR: cwd,
          SWIZ_DIRECT: "1",
          SWIZ_PLUGIN: "1",
          SWIZ_CAPTURE_INCOMING: "0",
          SWIZ_DAEMON_PORT: String(server.port),
          AI_TEST_NO_BACKEND: "1",
        },
        stdin: new Blob([JSON.stringify(payload)]),
        stdout: "pipe",
        stderr: "pipe",
      }
    )
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect(await proc.exited, stderr).toBe(0)
    expect(requests).toEqual(["agent-v1"])
    expect(JSON.parse(stdout)).toEqual({ systemMessage: message })
    const modules: string[] = JSON.parse(stderr)
    expect(modules.some((file) => file.endsWith("/dispatch-bootstrap.ts"))).toBe(true)
    return modules
  } finally {
    await server.stop(true)
  }
}

describe("daemon-backed dispatch client", () => {
  test.each([
    ["preToolUse", "Read"],
    ["preToolUse", "Bash"],
    ["postToolUse", "Bash"],
    ["stop", ""],
    ["subagentStop", ""],
    ["preCommit", ""],
  ] as const)("%s %s stays free of third-party and execution modules", async (event, tool) => {
    const modules = await dispatch(event, tool, "agent-v1")
    const heavy = /\/(?:node_modules\/|(?:cli|manifest|engine|execute|schemas|cli-output)\.ts$)/
    expect(modules.filter((file) => heavy.test(file)).slice(0, 10)).toEqual([])
  })

  test.each([undefined, "unknown"])("formats legacy responses with marker %s", async (version) => {
    const modules = await dispatch("preToolUse", "Read", version)
    expect(modules.some((file) => file.endsWith("/cli-output.ts"))).toBe(true)
  })
})
