import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { useTempDir } from "../utils/test-utils.ts"

// PROCESS_CONTRACT_TEST: recovery must emit the caller's native hook JSON at stdout.
const temp = useTempDir("swiz-wire-recovery-")
const index = join(import.meta.dir, "../../index.ts")
const healthyMachine = join(import.meta.dir, "../dispatch/fixtures/healthy-machine.ts")
const agents = [
  ["codex", "PreToolUse"],
  ["cursor", "preToolUse"],
  ["gemini", "BeforeTool"],
  ["antigravity", "PreToolUse"],
] as const

async function run(
  agent: string,
  event: string,
  options: {
    forced?: boolean
    payload?: string
    env?: Record<string, string>
    entry?: string
    preload?: string
    canonicalEvent?: string
  } = {}
) {
  const dir = await temp.create()
  const argv = options.entry
    ? [process.execPath, "--preload", healthyMachine, "--preload", options.preload!, options.entry]
    : [process.execPath, index, "dispatch"]
  argv.push("--agent", agent, options.canonicalEvent ?? "preToolUse", event)
  const child = Bun.spawn(argv, {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir,
      TMPDIR: dir,
      SWIZ_DIRECT: "1",
      SWIZ_NO_DAEMON: "1",
      SWIZ_TEST_FORCE_DISPATCH_FAILURE: options.forced ? "1" : "",
      AI_TEST_NO_BACKEND: "1",
      ...options.env,
    },
    stdin: new Blob([options.payload ?? "{"]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(code, stderr).toBe(0)
  return { output: JSON.parse(stdout.trim()), stderr }
}

function expectNativeAdvice(agent: string, output: Record<string, any>, text: string): void {
  expect(JSON.stringify(output)).toContain(text)
  if (agent === "codex") {
    expect(output.suppressOutput).toBeUndefined()
    expect(output.continue).toBeUndefined()
    expect(output.hookSpecificOutput?.permissionDecision).toBeUndefined()
    expect(output.hookSpecificOutput?.hookEventName).toBe("PreToolUse")
  } else if (agent === "cursor") {
    expect(output.agent_message).toContain(text)
    expect(output.hookSpecificOutput).toBeUndefined()
    expect(output.permission).toBeUndefined()
  } else if (agent === "gemini") {
    expect(output.systemMessage).toContain(text)
    expect(output.hookSpecificOutput).toBeUndefined()
    expect(output.decision).toBeUndefined()
  } else {
    expect(output).toMatchObject({ decision: "allow", reason: expect.stringContaining(text) })
    expect(output.hookSpecificOutput).toBeUndefined()
    expect(output.systemMessage).toBeUndefined()
  }
}

describe("native dispatch recovery", () => {
  test("Codex Stop details contain one short finding even with a verbose daemon", async () => {
    const reason = `Build failed.\nRun bun run build.\n${"diagnostic ".repeat(1000)}`
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json({
          decision: "block",
          reason,
          stopReason: reason,
          systemMessage: reason,
          hookExecutions: [{ stdout: reason }],
          _stopActions: [{ instruction: reason }],
        }),
    })
    try {
      const { output, stderr } = await run("codex", "Stop", {
        canonicalEvent: "stop",
        payload: JSON.stringify({ session_id: crypto.randomUUID() }),
        env: { SWIZ_NO_DAEMON: "", SWIZ_DAEMON_PORT: String(server.port) },
      })
      expect(stderr).toBe("")
      expect(JSON.stringify(output).length).toBeLessThan(400)
      expect(output).toEqual({ decision: "block", reason: "Build failed.\nRun bun run build." })
    } finally {
      await server.stop(true)
    }
  })

  for (const [agent, event] of agents) {
    test(`${agent} formats thin-entry malformed input recovery`, async () => {
      const { output, stderr } = await run(agent, event)
      expectNativeAdvice(agent, output, "Invalid dispatch payload")
      expect(stderr).toContain("Falling back to allow")
      expect(stderr).toContain("preToolUse")
    })

    test(`${agent} formats full-entry runtime failure with leading agent flags`, async () => {
      const { output, stderr } = await run(agent, event, { forced: true, payload: "{}" })
      expectNativeAdvice(agent, output, "forced dispatch failure")
      expect(stderr).toContain("dispatch preToolUse")
      expect(stderr).not.toContain("dispatch --agent")
    })

    test(`${agent} formats an expired local identity check`, async () => {
      const dir = await temp.create()
      const entry = join(dir, "entry.ts")
      const preload = join(dir, "preload.ts")
      await Bun.write(
        entry,
        `import { runThinDispatch } from ${JSON.stringify(join(import.meta.dir, "dispatch-bootstrap.ts"))}
await runThinDispatch(process.argv.slice(2))`
      )
      await Bun.write(
        preload,
        `import { spyOn } from "bun:test"
import * as client from ${JSON.stringify(join(import.meta.dir, "../dispatch/daemon-client.ts"))}
import * as execution from ${JSON.stringify(join(import.meta.dir, "../dispatch/execute.ts"))}
spyOn(client, "daemonClientTimeoutMs").mockReturnValue(30)
spyOn(client, "tryDaemonDispatch").mockResolvedValue({ kind: "unavailable" })
spyOn(execution, "executeDispatch").mockImplementation(() => new Promise(() => {}))`
      )
      const { output, stderr } = await run(agent, event, {
        entry,
        preload,
        payload: JSON.stringify({
          session_id: "wire-recovery",
          cwd: dir,
          tool_name: "Bash",
          tool_input: { command: "git push" },
        }),
      })
      expectNativeAdvice(agent, output, "fail-open")
      expect(stderr).toContain("allowing fail-open after identity timeout")
    })
  }

  test("Antigravity receives the required allow decision on a non-identity daemon timeout", async () => {
    const dir = await temp.create()
    const entry = join(dir, "entry.ts")
    const preload = join(dir, "preload.ts")
    await Bun.write(
      entry,
      `import { runThinDispatch } from ${JSON.stringify(join(import.meta.dir, "dispatch-bootstrap.ts"))}
await runThinDispatch(process.argv.slice(2))`
    )
    await Bun.write(
      preload,
      `import { spyOn } from "bun:test"
import * as client from ${JSON.stringify(join(import.meta.dir, "../dispatch/daemon-client.ts"))}
spyOn(client, "tryDaemonDispatch").mockResolvedValue({ kind: "timeout" })`
    )
    const { output, stderr } = await run("antigravity", "PreToolUse", {
      entry,
      preload,
      payload: JSON.stringify({ session_id: "timeout", cwd: dir }),
    })
    expect(output).toEqual({ decision: "allow" })
    expect(stderr).toContain("allowing without local re-run")
  })

  for (const [agent, event, expected] of [
    ["cursor", "stop", { followup_message: "Complete fixture work" }],
    ["gemini", "AfterAgent", { decision: "deny", reason: "Complete fixture work" }],
    ["antigravity", "Stop", { decision: "continue", reason: "Complete fixture work" }],
  ] as const) {
    test(`${agent} preserves a fast-path Stop block in its native contract`, async () => {
      const dir = await temp.create()
      const entry = join(dir, "entry.ts")
      const preload = join(dir, "preload.ts")
      await Bun.write(
        entry,
        `import { dispatchCommand } from ${JSON.stringify(join(import.meta.dir, "dispatch.ts"))}
await dispatchCommand.run(process.argv.slice(2))`
      )
      await Bun.write(
        preload,
        `import { spyOn } from "bun:test"
import * as tasks from ${JSON.stringify(join(import.meta.dir, "../utils/stop-incomplete-tasks-core.ts"))}
import * as settings from ${JSON.stringify(join(import.meta.dir, "../utils/hook-effective-settings.ts"))}
spyOn(tasks, "checkIncompleteTasks").mockResolvedValue({ decision: "block", reason: "Complete fixture work" })
spyOn(settings, "getEffectiveSwizSettingsForToolHook").mockResolvedValue({ autoContinue: true })`
      )
      const { output } = await run(agent, event, {
        entry,
        preload,
        canonicalEvent: "stop",
        payload: JSON.stringify({ session_id: "stop-fast-path", cwd: dir }),
      })
      expect(output).toEqual(expected)
    })
  }
})
