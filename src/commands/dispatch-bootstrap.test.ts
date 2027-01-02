import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { DISPATCH_TIMEOUTS, dispatchTimeoutSeconds } from "../dispatch/timeouts.ts"
import { swizDispatchLogPath } from "../temp-paths.ts"
import { daemonClientTimeoutMs } from "./dispatch-bootstrap.ts"

// PROCESS_CONTRACT_TEST: verifies the dispatch client's timeout fallback (exit code, stdout envelope, stderr notice) at the CLI boundary.
const indexPath = join(import.meta.dir, "../../index.ts")
const healthyMachine = join(import.meta.dir, "../dispatch/fixtures/healthy-machine.ts")
const tempDirs: string[] = []

async function timeoutRecords(dir: string) {
  const file = Bun.file(join(dir, basename(swizDispatchLogPath())))
  if (!(await file.exists())) return []
  return (await file.text())
    .split("\n")
    .filter((line) => line.startsWith("{") && line.includes('"daemon-client-timeout"'))
    .map((line) => JSON.parse(line))
}

async function expectTimeoutRecord(cwd: string, event: string) {
  const records = await timeoutRecords(cwd)
  expect(records).toEqual([
    {
      kind: "daemon-client-timeout",
      event,
      budgetMs: daemonClientTimeoutMs(event),
      cwd,
      ts: expect.any(String),
    },
  ])
  expect(Date.parse(records[0].ts)).toBeGreaterThan(0)
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

async function runShellHook(cwd: string, port: number, argv: string[], command = "git push") {
  const proc = Bun.spawn([process.execPath, "--preload", healthyMachine, ...argv], {
    cwd,
    stdin: new Blob([
      JSON.stringify({
        session_id: crypto.randomUUID(),
        cwd,
        _agent: "claude",
        tool_name: "Bash",
        tool_input: { command },
      }),
    ]),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: cwd,
      TMPDIR: cwd,
      SWIZ_DIRECT: "1",
      SWIZ_NO_DAEMON: "",
      SWIZ_DAEMON_PORT: String(port),
      AI_TEST_NO_BACKEND: "1",
    },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  expect(code, stderr).toBe(0)
  return { response: JSON.parse(stdout.trim()), stderr }
}

describe("daemonClientTimeoutMs", () => {
  test("leaves headroom under the agent hook timeout for every event", () => {
    for (const event of Object.keys(DISPATCH_TIMEOUTS)) {
      expect(daemonClientTimeoutMs(event)).toBeLessThan(dispatchTimeoutSeconds(event) * 1000)
    }
  })

  test("the client waits exactly the event budget: rewrite reserve cancels agent headroom", () => {
    expect(daemonClientTimeoutMs("userPromptSubmit")).toBe(
      DISPATCH_TIMEOUTS.userPromptSubmit! * 1000 + 3_000 - 3_000
    )
    for (const event of Object.keys(DISPATCH_TIMEOUTS)) {
      expect(daemonClientTimeoutMs(event)).toBe(8_000)
    }
  })
})

describe("runThinDispatch daemon timeout", () => {
  test.each([0, 3_000])(
    "local identity fallback respects the remaining budget after %ims daemon delay",
    async (daemonDelayMs) => {
      const tempDir = await mkdtemp(join(tmpdir(), "swiz-identity-fallback-"))
      tempDirs.push(tempDir)
      const preload = join(tempDir, "slow-identity.ts")
      // Include a cold start in both cases. Measure from CLI launch, like the
      // production deadline, so module loading cannot add to the simulated delay.
      const startupDelayMs = 2_000
      // A decision at 8.2s outlives the ordinary 8s budget but fits the identity
      // budget of 10s. The delayed daemon pushes it past that deadline.
      const decisionAtMs = 8_200 + daemonDelayMs
      await Bun.write(
        preload,
        `import { spyOn } from "bun:test"
import * as execution from ${JSON.stringify(join(import.meta.dir, "../dispatch/execute.ts"))}
spyOn(execution, "executeDispatch").mockImplementation(async () => {
  await Bun.sleep(Math.max(0, ${decisionAtMs} - performance.now()))
  return {
    response: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Identity remains unverified." } },
    timing: { route: "preToolUse", stages: {}, hookCount: 1 },
  }
})
await Bun.sleep(${startupDelayMs})`
      )
      let daemonReceivedAt = 0
      const server = Bun.serve({
        port: 0,
        fetch: async () => {
          daemonReceivedAt = performance.now()
          await Bun.sleep(daemonDelayMs)
          return new Response("unavailable", { status: 503 })
        },
      })
      try {
        const started = performance.now()
        const { response, stderr } = await runShellHook(tempDir, server.port!, [
          "--preload",
          preload,
          indexPath,
          "dispatch",
          "--agent",
          "claude",
          "preToolUse",
          "PreToolUse",
        ])
        const elapsedMs = performance.now() - started
        expect(daemonReceivedAt - started).toBeGreaterThanOrEqual(startupDelayMs)
        expect(elapsedMs).toBeGreaterThan(8_000)
        expect(stderr).not.toContain("allowing without waiting")
        if (daemonDelayMs) {
          expect(response.hookSpecificOutput.permissionDecision).not.toBe("deny")
          expect(response.hookSpecificOutput.additionalContext).toContain("fail-open")
          expect(stderr).toContain("allowing fail-open after identity timeout")
        } else {
          expect(response.hookSpecificOutput.permissionDecision).toBe("deny")
        }
        expect(
          elapsedMs,
          `Daemon received the request after ${Math.round(daemonReceivedAt - started)}ms. ${stderr}`
        ).toBeLessThan(dispatchTimeoutSeconds("preToolUse") * 1000)
      } finally {
        await server.stop(true)
      }
    },
    15_000
  )

  test.each([
    {
      name: "bounds a slow identity daemon reply",
      command: "git push",
      timeLeft: 1_000,
      requests: 1,
    },
    {
      name: "skips an identity check whose deadline passed at startup",
      command: "git push",
      timeLeft: 0,
      requests: 0,
    },
    {
      name: "preserves the independent timeout for ordinary hooks",
      command: "git status",
      timeLeft: 0,
      requests: 1,
    },
  ])("$name", async ({ command, timeLeft, requests }) => {
    const dir = await mkdtemp(join(tmpdir(), "swiz-dispatch-deadline-"))
    tempDirs.push(dir)
    const entry = join(dir, "entry.ts")
    const budget = daemonClientTimeoutMs(
      "preToolUse",
      JSON.stringify({ tool_name: "Bash", tool_input: { command } })
    )
    const daemonReply = { systemMessage: "Daemon completed the check." }
    // A loopback connection can use the entire remaining second before the
    // server sees a request. Observe dispatch in the child and let the real
    // transport deadline cancel the simulated reply.
    await Bun.write(
      entry,
      `import { setTimeout as delay } from "node:timers/promises"
import { runThinDispatch } from ${JSON.stringify(join(import.meta.dir, "dispatch-bootstrap.ts"))}
globalThis.fetch = async (url, { method, signal }) => {
  process.stderr.write(method + " " + new URL(url).pathname + "\\n")
  if (${timeLeft}) {
    signal.addEventListener("abort", () => process.stderr.write("daemon request aborted\\n"), { once: true })
    await delay(${timeLeft + 1_000}, undefined, { signal })
  }
  return Response.json(${JSON.stringify(daemonReply)})
}
await runThinDispatch(["preToolUse", "PreToolUse"], performance.now() - ${budget - timeLeft})`
    )
    const { response, stderr } = await runShellHook(dir, 1, [entry], command)
    expect(stderr.match(/^POST \/dispatch$/gm) ?? [], stderr).toHaveLength(requests)
    if (timeLeft) {
      expect(stderr).toContain("daemon request aborted")
      const records = await timeoutRecords(dir)
      expect(records).toHaveLength(1)
      expect(records[0].event).toBe("preToolUse")
      expect(records[0].budgetMs).toBeGreaterThan(0)
      expect(records[0].budgetMs).toBeLessThanOrEqual(timeLeft)
    } else expect(await timeoutRecords(dir)).toEqual([])
    if (command === "git push")
      expect(response).toMatchObject({
        hookSpecificOutput: { additionalContext: expect.stringContaining("fail-open") },
      })
    else expect(response).toEqual(daemonReply)
  })

  for (const [event, hookEventName] of [
    ["stop", "Stop"],
    ["subagentStop", "SubagentStop"],
    ["postCompact", "PostCompact"],
  ] as const) {
    test(`${event} honors its fallback policy after a daemon timeout response`, async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "swiz-bootstrap-policy-"))
      tempDirs.push(tempDir)
      const marker = join(tempDir, "local-execution.txt")
      const preload = join(tempDir, "local-execution.ts")
      const entry = join(tempDir, "thin-dispatch.ts")
      const executePath = join(import.meta.dir, "../dispatch/execute.ts")
      await Bun.write(
        entry,
        `import { runThinDispatch } from ${JSON.stringify(join(import.meta.dir, "dispatch-bootstrap.ts"))}
await runThinDispatch(process.argv.slice(2))`
      )
      await Bun.write(
        preload,
        `import { spyOn } from "bun:test"
import * as execution from ${JSON.stringify(executePath)}
spyOn(execution, "executeDispatch").mockImplementation(async (request) => {
    await Bun.write(${JSON.stringify(marker)}, request.canonicalEvent)
    return {
      response: { decision: "block", reason: "Local Stop safeguard blocked termination." },
      timing: { route: "blocking", stages: {}, hookCount: 1 },
    }
})`
      )
      let requests = 0
      const server = Bun.serve({
        port: 0,
        fetch: () => {
          requests++
          return new Response("Dispatch deadline exceeded", { status: 504 })
        },
      })
      try {
        const proc = Bun.spawn(["bun", "--preload", preload, entry, event, hookEventName], {
          cwd: tempDir,
          stdin: new Blob([
            JSON.stringify({ session_id: crypto.randomUUID(), cwd: tempDir, _agent: "claude" }),
          ]),
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            HOME: tempDir,
            TMPDIR: tempDir,
            SWIZ_DIRECT: "1",
            SWIZ_NO_DAEMON: "",
            SWIZ_DAEMON_PORT: String(server.port),
            AI_TEST_NO_BACKEND: "1",
          },
        })
        const [stdout, stderr] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ])
        await proc.exited
        expect(proc.exitCode).toBe(0)
        expect(requests).toBe(1)
        const response = JSON.parse(stdout.trim())
        if (event === "postCompact") {
          expect(response).toEqual({
            systemMessage: expect.stringMatching(/^Swiz skipped context hooks.*daemon.*8s.*$/),
          })
          expect(await Bun.file(marker).exists()).toBe(false)
          expect(stderr).toContain("allowing without local re-run")
        } else {
          expect(stderr).toBe("")
          expect(response.decision).toBe("block")
          expect(response.reason).toBe("Local Stop safeguard blocked termination.")
          expect(await Bun.file(marker).text()).toBe(event)
          expect(stderr).not.toContain("allowing without local re-run")
        }
        await expectTimeoutRecord(tempDir, event)
      } finally {
        await server.stop(true)
      }
    })
  }

  test("allows without a local re-run when the daemon hangs", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "swiz-bootstrap-"))
    tempDirs.push(tempDir)
    let requests = 0
    // Accepts the dispatch and never answers, like a daemon stuck on slow hooks.
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        requests++
        return new Promise<Response>(() => {})
      },
    })
    try {
      const started = Date.now()
      const proc = Bun.spawn(["bun", indexPath, "dispatch", "postCompact", "PostCompact"], {
        cwd: tempDir,
        stdin: new Blob([JSON.stringify({ session_id: "s-timeout", cwd: tempDir })]),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          HOME: tempDir,
          TMPDIR: tempDir,
          SWIZ_DIRECT: "1",
          // CI sets SWIZ_NO_DAEMON=1, which would skip the daemon path under test.
          SWIZ_NO_DAEMON: "",
          SWIZ_DAEMON_PORT: String(server.port),
          AI_TEST_NO_BACKEND: "1",
        },
      })
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      await proc.exited
      const elapsed = Date.now() - started

      expect(proc.exitCode).toBe(0)
      expect(requests).toBe(1)
      expect(JSON.parse(stdout.trim())).toEqual({
        systemMessage: expect.stringMatching(/^Swiz skipped context hooks.*daemon.*8s.*$/),
      })
      await expectTimeoutRecord(tempDir, "postCompact")
      expect(stderr).toContain("allowing without local re-run")
      // Must finish inside the agent budget, including context humanising.
      expect(elapsed).toBeLessThan(dispatchTimeoutSeconds("postCompact") * 1000)
    } finally {
      await server.stop(true)
    }
  }, 35_000)
})
