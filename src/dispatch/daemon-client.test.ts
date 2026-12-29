import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DAEMON_CIRCUIT_OPEN_MS,
  DAEMON_CIRCUIT_TRIP_THRESHOLD,
  daemonDispatchPolicy,
  enrichDispatchPayload,
  readDaemonCircuitState,
  resetDaemonBackoff,
  tryDaemonDispatch,
} from "./daemon-client.ts"
import { GIT_HOOK_EVENTS } from "./git-hook-events.ts"
import {
  DISPATCH_TIMEOUTS,
  dispatchTimeoutSeconds,
  HOOK_CONTEXT_HUMANISE_TIMEOUT_MS,
} from "./timeouts.ts"

const envKeys = [
  "SWIZ_NO_DAEMON",
  "SWIZ_DAEMON_PORT",
  "AI_TEST_NO_BACKEND",
  "TERM_PROGRAM",
  "ITERM_SESSION_ID",
  "SWIZ_CLIENT_TEST_CONTEXT",
  "CODEX_CLIENT_TEST_CONTEXT",
  "CURSOR_CLIENT_TEST_CONTEXT",
  "GEMINI_CLIENT_TEST_CONTEXT",
  "ANTHROPIC_CLIENT_TEST_CONTEXT",
  "CLIENT_TEST_UNRELATED",
] as const
const originalEnv = new Map(envKeys.map((key) => [key, process.env[key]]))

beforeEach(() => {
  process.env.AI_TEST_NO_BACKEND = "1"
  process.env.SWIZ_NO_DAEMON = ""
  resetDaemonBackoff()
})

afterEach(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetDaemonBackoff()
})

function respond(response: Response): () => Promise<Response> {
  return async () => response
}

describe("shared daemon transport", () => {
  test("sends the original payload and event names and returns the daemon envelope", async () => {
    const received: {
      method: string
      event: string | null
      hook: string | null
      body: string
    }[] = []
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        received.push({
          method: req.method,
          event: url.searchParams.get("event"),
          hook: url.searchParams.get("hookEventName"),
          body: await req.text(),
        })
        return Response.json({ decision: "block", reason: "fixture reason" })
      },
    })
    process.env.SWIZ_DAEMON_PORT = String(server.port)
    const payload = JSON.stringify({ cwd: "/fixture", tool_input: { command: "echo fixture" } })
    try {
      const result = await tryDaemonDispatch("pre Tool/Use", "Pre Tool & Use", payload, {
        timeoutMs: 1000,
      })
      expect(result).toEqual({
        kind: "response",
        response: { decision: "block", reason: "fixture reason" },
      })
      expect(received).toEqual([
        {
          method: "POST",
          event: "pre Tool/Use",
          hook: "Pre Tool & Use",
          body: payload,
        },
      ])
    } finally {
      await server.stop(true)
    }
  })

  test("the deadline covers a response body that stalls after successful headers", async () => {
    let bodyStarted = false
    let bodyAborted = false
    const result = await tryDaemonDispatch("preToolUse", "PreToolUse", "{}", {
      timeoutMs: 250,
      // Deliver headers immediately so connection scheduling cannot consume the
      // budget before the stalled-body behavior under test starts.
      fetch: async (_url, { signal }) => {
        return new Response(
          new ReadableStream({
            start(controller) {
              bodyStarted = true
              controller.enqueue(new TextEncoder().encode('{"reason":'))
              signal!.addEventListener(
                "abort",
                () => {
                  bodyAborted = true
                  controller.error(signal!.reason)
                },
                { once: true }
              )
            },
          }),
          { headers: { "Content-Type": "application/json" } }
        )
      },
    })
    expect(bodyStarted).toBe(true)
    expect(bodyAborted).toBe(true)
    expect(result).toEqual({ kind: "timeout" })
  })

  test("a request that never receives headers reports timeout", async () => {
    const pending = Promise.withResolvers<Response>()
    const server = Bun.serve({ port: 0, fetch: () => pending.promise })
    process.env.SWIZ_DAEMON_PORT = String(server.port)
    try {
      expect(await tryDaemonDispatch("stop", "Stop", "{}", { timeoutMs: 25 })).toEqual({
        kind: "timeout",
      })
    } finally {
      pending.resolve(Response.json({}))
      await server.stop(true)
    }
  })

  test.each([
    [200, "response"],
    [503, "unavailable"],
    [504, "timeout"],
  ] as const)("HTTP %i is classified as %s", async (status, kind) => {
    const result = await tryDaemonDispatch("stop", "Stop", "{}", {
      fetch: respond(Response.json({}, { status })),
    })
    expect(result.kind).toBe(kind)
  })

  test("transport failure and malformed JSON are unavailable rather than timeout", async () => {
    const failingFetch = async () => {
      throw new Error("fixture connection failed")
    }
    expect(await tryDaemonDispatch("stop", "Stop", "{}", { fetch: failingFetch })).toEqual({
      kind: "unavailable",
    })
    resetDaemonBackoff()
    expect(
      await tryDaemonDispatch("stop", "Stop", "{}", {
        fetch: respond(new Response("invalid JSON")),
      })
    ).toEqual({ kind: "unavailable" })
  })

  test("failure backoff suppresses requests until explicitly reset", async () => {
    let calls = 0
    const send = async () => {
      calls++
      return calls === 1 ? new Response("unavailable", { status: 503 }) : Response.json({})
    }
    expect((await tryDaemonDispatch("preToolUse", "PreToolUse", "{}", { fetch: send })).kind).toBe(
      "unavailable"
    )
    expect((await tryDaemonDispatch("preToolUse", "PreToolUse", "{}", { fetch: send })).kind).toBe(
      "unavailable"
    )
    expect(calls).toBe(1)
    resetDaemonBackoff()
    expect((await tryDaemonDispatch("preToolUse", "PreToolUse", "{}", { fetch: send })).kind).toBe(
      "response"
    )
    expect(calls).toBe(2)
  })

  test("SWIZ_NO_DAEMON skips transport", async () => {
    process.env.SWIZ_NO_DAEMON = "1"
    let calls = 0
    const send = async () => {
      calls++
      return Response.json({})
    }
    expect(await tryDaemonDispatch("stop", "Stop", "{}", { fetch: send })).toEqual({
      kind: "unavailable",
    })
    expect(calls).toBe(0)
  })

  for (const [agent, event, field] of [
    ["codex", "PreToolUse", "systemMessage"],
    ["cursor", "preToolUse", "agent_message"],
    ["gemini", "BeforeTool", "systemMessage"],
    ["antigravity", "PreToolUse", "reason"],
  ]) {
    test.each(["timeout", "unavailable"])(
      `${agent} emits native identity advice on %s`,
      async (failure) => {
        if (failure === "unavailable") {
          await tryDaemonDispatch("preToolUse", "PreToolUse", "{}", {
            fetch: respond(new Response(null, { status: 503 })),
          })
        }
        const result = await tryDaemonDispatch(
          "preToolUse",
          event!,
          JSON.stringify({
            _agent: agent,
            tool_name: "Bash",
            tool_input: { command: "git push" },
          }),
          { fetch: respond(new Response(null, { status: failure === "timeout" ? 504 : 503 })) }
        )
        expect(result.kind).toBe("response")
        if (result.kind !== "response") throw new Error("Missing identity advice")
        expect(result.response[field!]).toContain("fail-open")
        expect(result.response.permission).toBeUndefined()
        expect(result.response.decision).toBe(agent === "antigravity" ? "allow" : undefined)
        if (agent === "codex") {
          expect(result.response.suppressOutput).toBeUndefined()
          expect(result.response.hookSpecificOutput?.permissionDecision).toBeUndefined()
        } else expect(result.response.hookSpecificOutput).toBeUndefined()
      }
    )
  }

  test.each([
    [undefined, 7943],
    ["not-a-number", 7943],
    ["0", 7943],
    ["-2", 7943],
    ["9123", 9123],
  ] as const)("port setting %s selects %i", async (configured, expected) => {
    if (configured === undefined) delete process.env.SWIZ_DAEMON_PORT
    else process.env.SWIZ_DAEMON_PORT = configured
    let url = ""
    const send = async (input: string) => {
      url = String(input)
      return Response.json({})
    }
    await tryDaemonDispatch("stop", "Stop", "{}", { fetch: send })
    expect(new URL(url).origin).toBe(`http://127.0.0.1:${expected}`)
  })
})

describe("dispatch fallback policy", () => {
  test("Stop events retain local checks after timeout", () => {
    expect(daemonDispatchPolicy("stop")).toEqual({
      timeoutMs: dispatchTimeoutSeconds("stop") * 1000 - 3000,
      timeoutFallback: "local",
    })
    expect(daemonDispatchPolicy("subagentStop").timeoutFallback).toBe("local")
  })

  test("git hooks retain local checks after timeout", () => {
    // A slow daemon must not let a commit or push skip its checks.
    for (const event of GIT_HOOK_EVENTS) {
      expect(daemonDispatchPolicy(event).timeoutFallback).toBe("local")
    }
  })

  test("other events allow after timeout with client headroom", () => {
    for (const [event, seconds] of Object.entries(DISPATCH_TIMEOUTS)) {
      if (event === "stop" || event === "preSkillShellCommand") continue
      const policy = daemonDispatchPolicy(event)
      expect(policy.timeoutFallback).toBe(GIT_HOOK_EVENTS.has(event) ? "local" : "allow")
      expect(policy.timeoutMs).toBe(seconds * 1000 - 3000 + HOOK_CONTEXT_HUMANISE_TIMEOUT_MS)
      expect(policy.timeoutMs).toBeLessThan(dispatchTimeoutSeconds(event) * 1000)
    }
    expect(daemonDispatchPolicy("unknownEvent")).toEqual({
      // An unlisted event gets the same 8s budget as every listed one.
      timeoutMs: 8_000 + HOOK_CONTEXT_HUMANISE_TIMEOUT_MS - 3_000,
      timeoutFallback: "allow",
    })
  })

  test("injected skill commands block after timeout with the same client headroom", () => {
    expect(daemonDispatchPolicy("preSkillShellCommand")).toEqual({
      timeoutMs: dispatchTimeoutSeconds("preSkillShellCommand") * 1000 - 3000,
      timeoutFallback: "block",
    })
  })
})

describe("daemon circuit breaker", () => {
  const dirs: string[] = []
  const circuit = async () => {
    const dir = await mkdtemp(join(tmpdir(), "swiz-daemon-circuit-test-"))
    dirs.push(dir)
    return join(dir, "circuit")
  }
  /** Never answers; rejects when the client deadline aborts the request. */
  const hang = (_url: string, init: RequestInit): Promise<Response> =>
    new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
    })
  const ok = async (): Promise<Response> => Response.json({ systemMessage: "ok" })
  let savedNoDaemon: string | undefined

  beforeEach(() => {
    // These tests exercise the transport itself, so neither a test-wide daemon
    // opt-out nor an earlier test's in-memory backoff may short-circuit it.
    savedNoDaemon = process.env.SWIZ_NO_DAEMON
    delete process.env.SWIZ_NO_DAEMON
    resetDaemonBackoff()
  })

  afterEach(async () => {
    if (savedNoDaemon === undefined) delete process.env.SWIZ_NO_DAEMON
    else process.env.SWIZ_NO_DAEMON = savedNoDaemon
    resetDaemonBackoff()
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  /** One dispatch as a fresh process would make it: no in-memory backoff carried over. */
  const dispatch = async (
    circuitPath: string,
    fetch: (url: string, init: RequestInit) => Promise<Response>
  ) => {
    resetDaemonBackoff()
    return await tryDaemonDispatch("preToolUse", "PreToolUse", "{}", {
      fetch,
      timeoutMs: 20,
      circuitPath,
    })
  }

  test("one slow dispatch does not open the breaker", async () => {
    const circuitPath = await circuit()
    expect(await dispatch(circuitPath, hang)).toEqual({ kind: "timeout" })
    expect(await readDaemonCircuitState(circuitPath)).toMatchObject({
      openedAt: 0,
      consecutiveTimeouts: 1,
      trips: 0,
    })

    // The next dispatch still reaches the daemon, so its checks still run.
    let contacted = 0
    const next = await dispatch(circuitPath, async () => {
      contacted += 1
      return ok()
    })
    expect(next.kind).toBe("response")
    expect(contacted).toBe(1)
  })

  test("consecutive timeouts open it, and the next dispatch never contacts the daemon", async () => {
    const circuitPath = await circuit()
    for (let i = 0; i < DAEMON_CIRCUIT_TRIP_THRESHOLD; i++) {
      expect(await dispatch(circuitPath, hang)).toEqual({ kind: "timeout" })
    }
    const opened = await readDaemonCircuitState(circuitPath)
    expect(opened.openedAt).toBeGreaterThan(0)
    expect(opened.trips).toBe(1)
    expect(opened.lastTripAt).toBe(opened.openedAt)

    let contacted = 0
    const skipped = await dispatch(circuitPath, async () => {
      contacted += 1
      return ok()
    })
    expect(skipped).toEqual({ kind: "timeout", skipped: true })
    expect(contacted).toBe(0)
  })

  test.each([
    ["invalid health response", null, {}, ["HEAD"]],
    ["lost daemon response", "23", null, ["HEAD", "POST"]],
    ["daemon execution error", "23", { error: "dispatch failed" }, ["HEAD", "POST"]],
  ] as const)("an identity retry is advisory after %s", async (_name, pid, body, expected) => {
    const circuitPath = await circuit()
    await Bun.write(circuitPath, JSON.stringify({ openedAt: Date.now(), consecutiveTimeouts: 2 }))
    const methods: string[] = []
    const payload = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "git commit -m fixture" },
      tool_response: { sha: "a".repeat(40) },
    })
    const result = await tryDaemonDispatch("postToolUse", "PostToolUse", payload, {
      circuitPath,
      fetch: async (_url, init) => {
        methods.push(init.method!)
        if (init.method === "HEAD")
          return new Response(null, { headers: pid ? { "x-swiz-daemon-pid": pid } : {} })
        return Response.json(body)
      },
    })
    expect(methods).toEqual([...expected])
    expect(result).toMatchObject({
      kind: "response",
      response: { hookSpecificOutput: { additionalContext: expect.stringContaining("fail-open") } },
    })
    if (result.kind === "response") expect(result.response.decision).toBeUndefined()
    expect((await readDaemonCircuitState(circuitPath)).openedAt).toBeGreaterThan(0)
  })

  test("protected retries also recover during process-local backoff", async () => {
    const payload = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "swiz gh api user" },
    })
    await tryDaemonDispatch("preToolUse", "PreToolUse", "{}", {
      fetch: respond(new Response(null, { status: 503 })),
    })
    const methods: string[] = []
    const recovered = await tryDaemonDispatch("preToolUse", "PreToolUse", payload, {
      fetch: async (_url, init) => {
        methods.push(init.method!)
        return init.method === "HEAD"
          ? new Response(null, { headers: { "x-swiz-daemon-pid": "23" } })
          : Response.json({ systemMessage: "checked" })
      },
    })
    expect(methods).toEqual(["HEAD", "POST"])
    expect(recovered).toEqual({ kind: "response", response: { systemMessage: "checked" } })
    expect((await tryDaemonDispatch("preToolUse", "PreToolUse", "{}", { fetch: ok })).kind).toBe(
      "response"
    )
  })

  test("an answer between two timeouts resets the count", async () => {
    const circuitPath = await circuit()
    await dispatch(circuitPath, hang)
    expect((await dispatch(circuitPath, ok)).kind).toBe("response")
    expect((await readDaemonCircuitState(circuitPath)).consecutiveTimeouts).toBe(0)
    await dispatch(circuitPath, hang)

    const state = await readDaemonCircuitState(circuitPath)
    expect(state).toMatchObject({ openedAt: 0, consecutiveTimeouts: 1, trips: 0 })
  })

  test.each([1, DAEMON_CIRCUIT_TRIP_THRESHOLD])(
    "an in-flight healthy answer clears %i overlapping timeouts",
    async (timeouts) => {
      const circuitPath = await circuit()
      const started = Promise.withResolvers<void>()
      const answer = Promise.withResolvers<Response>()
      const healthy = tryDaemonDispatch("preToolUse", "PreToolUse", "{}", {
        circuitPath,
        timeoutMs: 2_000,
        fetch: async () => {
          started.resolve()
          return answer.promise
        },
      })
      await started.promise
      for (let i = 0; i < timeouts; i++) {
        expect(await dispatch(circuitPath, hang)).toEqual({ kind: "timeout" })
      }
      const before = await readDaemonCircuitState(circuitPath)
      expect(before.consecutiveTimeouts).toBe(timeouts)
      answer.resolve(await ok())
      expect((await healthy).kind).toBe("response")
      expect(await readDaemonCircuitState(circuitPath)).toMatchObject({
        openedAt: 0,
        consecutiveTimeouts: 0,
        trips: before.trips,
      })

      await dispatch(circuitPath, hang)
      expect(await readDaemonCircuitState(circuitPath)).toMatchObject({
        openedAt: 0,
        consecutiveTimeouts: 1,
        trips: before.trips,
      })
    }
  )

  test("closing records how long tool hooks went unchecked", async () => {
    const circuitPath = await circuit()
    const trippedAt = Date.now() - DAEMON_CIRCUIT_OPEN_MS - 5_000
    await Bun.write(
      circuitPath,
      JSON.stringify({
        openedAt: trippedAt,
        consecutiveTimeouts: 2,
        trips: 3,
        lastTripAt: trippedAt,
        openMsTotal: 1_000,
      })
    )
    expect((await dispatch(circuitPath, ok)).kind).toBe("response")

    const closed = await readDaemonCircuitState(circuitPath)
    expect(closed).toMatchObject({ openedAt: 0, consecutiveTimeouts: 0, trips: 3 })
    expect(closed.openMsTotal).toBeGreaterThanOrEqual(1_000 + DAEMON_CIRCUIT_OPEN_MS + 5_000)
  })

  test("after the window one probe goes through and a healthy answer closes the breaker", async () => {
    const circuitPath = await circuit()
    // The earlier marker format, a bare timestamp, must still be honoured.
    await Bun.write(circuitPath, String(Date.now() - DAEMON_CIRCUIT_OPEN_MS - 1_000))

    const probe = await tryDaemonDispatch("preToolUse", "PreToolUse", "{}", {
      fetch: ok,
      circuitPath,
    })
    expect(probe).toEqual({ kind: "response", response: { systemMessage: "ok" } })
    expect((await readDaemonCircuitState(circuitPath)).openedAt).toBe(0)

    const next = await tryDaemonDispatch("preToolUse", "PreToolUse", "{}", {
      fetch: ok,
      circuitPath,
    })
    expect(next.kind).toBe("response")
  })

  test("a probe that hangs re-arms the breaker for the whole window", async () => {
    const circuitPath = await circuit()
    const expired = Date.now() - DAEMON_CIRCUIT_OPEN_MS - 1_000
    await Bun.write(circuitPath, String(expired))

    const probe = await tryDaemonDispatch("preToolUse", "PreToolUse", "{}", {
      fetch: hang,
      timeoutMs: 20,
      circuitPath,
    })
    expect(probe).toEqual({ kind: "timeout" })
    expect((await readDaemonCircuitState(circuitPath)).openedAt).toBeGreaterThan(expired + 1_000)
  })

  test("control: without a marker path an injected transport is never skipped", async () => {
    const result = await tryDaemonDispatch("preToolUse", "PreToolUse", "{}", { fetch: ok })
    expect(result.kind).toBe("response")
  })
})

describe("dispatch payload enrichment", () => {
  test("captures supported environment and terminal context without unrelated variables", () => {
    process.env.TERM_PROGRAM = "WezTerm"
    for (const prefix of ["SWIZ", "CODEX", "CURSOR", "GEMINI", "ANTHROPIC"]) {
      process.env[`${prefix}_CLIENT_TEST_CONTEXT`] = "fixture-context"
    }
    process.env.CLIENT_TEST_UNRELATED = "unrelated-fixture"
    const payload: Record<string, any> = { cwd: "/fixture" }
    enrichDispatchPayload(payload, "codex", performance.now())
    expect(payload._terminal).toEqual({ app: "wezterm", name: "WezTerm" })
    for (const prefix of ["SWIZ", "CODEX", "CURSOR", "GEMINI", "ANTHROPIC"]) {
      expect(payload._env[`${prefix}_CLIENT_TEST_CONTEXT`]).toBe("fixture-context")
    }
    expect(Object.hasOwn(payload._env, "CLIENT_TEST_UNRELATED")).toBe(false)
    expect(payload._agent).toBe("codex")
    expect(payload._swizTiming.cliBootstrapMs).toBeGreaterThanOrEqual(0)
    expect(payload.cwd).toBe("/fixture")
  })

  test("carries the caller's iTerm2 pane, which the daemon cannot see", () => {
    const paneId = "0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0"
    process.env.TERM_PROGRAM = "iTerm.app"
    process.env.ITERM_SESSION_ID = `w0t1p0:${paneId}`
    const payload: Record<string, any> = { cwd: "/fixture" }
    enrichDispatchPayload(payload, "claude")
    expect(payload._terminal).toEqual({ app: "iterm2", name: "iTerm2", paneId })
    expect(payload._env).not.toHaveProperty("ITERM_SESSION_ID")
  })

  test("preserves caller-supplied enrichment and timing when no new start time is supplied", () => {
    const env = { SWIZ_CLIENT_TEST_CONTEXT: "already-captured" }
    const terminal = { app: "fixture-terminal", name: "Fixture terminal" }
    const timing = { cliBootstrapMs: 12 }
    const payload = { _env: env, _terminal: terminal, _agent: "claude", _swizTiming: timing }
    enrichDispatchPayload(payload, "codex")
    expect(payload._env).toBe(env)
    expect(payload._terminal).toBe(terminal)
    expect(payload._agent).toBe("claude")
    expect(payload._swizTiming).toBe(timing)
  })
})
