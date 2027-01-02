import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { CodexPreToolUseStdoutSchema } from "agent-hook-schemas/codex"
import stopLifecycleTasks from "../../../hooks/stop-lifecycle-tasks.ts"
import type { HookGroup } from "../../manifest.ts"
import type { SwizHook } from "../../SwizHook.ts"
import { TaskStateCache } from "../../tasks/task-state-cache.ts"
import {
  buildConcurrentFileEditGuidance,
  buildConcurrentWorkGuidance,
} from "../../utils/concurrent-work-guidance.ts"
import {
  acquireEnvLock,
  initTestGitRepo,
  releaseEnvLockFn,
  useTempDir,
} from "../../utils/test-utils.ts"
import { resolveSessionLines } from "../../utils/transcript.ts"
import { CappedMap } from "./cache/capped-map.ts"
import { LastUserMessageCache } from "./cache/last-user-message-cache.ts"
import { createMetrics, serializeMetrics } from "./cache/metrics.ts"
import { TranscriptIndexCache } from "./cache/transcript-index-cache.ts"
import {
  buildDispatchRoutesContext,
  type DispatchRoutesContext,
  handleDispatchActive,
  handleDispatchRoute,
  maybeSuppressDuplicateAllowMessage,
  prepareLifecycleTaskDispatch,
  reapStaleDispatches,
} from "./dispatch-routes.ts"
import { snapshotSessionDivergence } from "./divergence.ts"
import {
  ACTIVE_LIFECYCLE_TASKS_PAYLOAD_KEY,
  LifecycleTaskRegistry,
} from "./lifecycle-task-registry.ts"
import type { ActiveHookDispatch } from "./types.ts"
import type { DaemonWebServerContext } from "./web-server-context.ts"
import { DaemonWorkerRuntime } from "./worker-runtime.ts"

const temp = useTempDir("swiz-dispatch-routes-")
let previousHome: string | undefined
let previousNoBackend: string | undefined

beforeEach(async () => {
  const home = await temp.create()
  await acquireEnvLock()
  previousHome = process.env.HOME
  previousNoBackend = process.env.AI_TEST_NO_BACKEND
  process.env.HOME = home
  process.env.AI_TEST_NO_BACKEND = "1"
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousNoBackend === undefined) delete process.env.AI_TEST_NO_BACKEND
  else process.env.AI_TEST_NO_BACKEND = previousNoBackend
  releaseEnvLockFn()
})

const DISPATCH_CONTEXT_KEYS = [
  "projectMetrics",
  "getProjectMetrics",
  "globalMetrics",
  "sessionActivity",
  "sessionTerminals",
  "sessionToolCalls",
  "sessionToolUsage",
  "sessionDivergence",
  "activeHookDispatches",
  "workerRuntime",
  "touchProject",
  "registerProjectWatchers",
  "manifestCache",
  "repositoryCapabilityCache",
  "transcriptIndex",
  "lastUserMessageCache",
  "taskStateCache",
  "lifecycleTaskRegistry",
  "recentHookAllowMessages",
] as const satisfies readonly (keyof DispatchRoutesContext)[]

function activeDispatch(
  requestId: string,
  startedAt: number,
  cwd = "/repo",
  sessionId: string | null = "session-1"
): ActiveHookDispatch {
  return {
    requestId,
    canonicalEvent: "preToolUse",
    hookEventName: "PreToolUse",
    cwd,
    sessionId,
    hooks: ["test-hook"],
    startedAt,
  }
}

function createDispatchContext(manifest: HookGroup[] = []): DispatchRoutesContext {
  const projectMetrics = new Map<string, ReturnType<typeof createMetrics>>()
  return {
    sessionDivergence: new Map(),
    projectMetrics,
    getProjectMetrics: (cwd) => {
      const existing = projectMetrics.get(cwd)
      if (existing) return existing
      const metrics = createMetrics()
      projectMetrics.set(cwd, metrics)
      return metrics
    },
    globalMetrics: createMetrics(),
    sessionActivity: new Map(),
    sessionTerminals: new Map(),
    sessionToolCalls: new Map(),
    sessionToolUsage: new Map(),
    activeHookDispatches: new Map(),
    workerRuntime: new DaemonWorkerRuntime({ enabled: false }),
    touchProject: () => {},
    registerProjectWatchers: () => {},
    manifestCache: {
      get: async () => manifest,
    } as unknown as DispatchRoutesContext["manifestCache"],
    repositoryCapabilityCache: {
      get: async (cwd: string) => ({
        canonicalRoot: cwd,
        repoKey: "dispatch-route-test",
        isRepo: true,
        repoSlug: "owner/repo",
        hasGhCli: true,
        resolvedAt: Date.now(),
      }),
    } as unknown as DispatchRoutesContext["repositoryCapabilityCache"],
    transcriptIndex: {
      get: async () => null,
    } as unknown as DispatchRoutesContext["transcriptIndex"],
    lastUserMessageCache: new LastUserMessageCache(),
    taskStateCache: {
      watchSession: () => {},
    } as unknown as DispatchRoutesContext["taskStateCache"],
    lifecycleTaskRegistry: new LifecycleTaskRegistry(),
    recentHookAllowMessages: new CappedMap(10),
  }
}

describe("dispatch route context", () => {
  test("copies exactly the dispatch route capabilities", () => {
    const sentinels = new Map<PropertyKey, unknown>()
    const source = new Proxy<Record<PropertyKey, unknown>>(
      {},
      {
        get: (_target, key) => {
          if (!sentinels.has(key)) sentinels.set(key, Object.freeze({ key }))
          return sentinels.get(key)
        },
      }
    ) as unknown as DaemonWebServerContext

    const result = buildDispatchRoutesContext(source)

    expect(Object.keys(result).sort()).toEqual([...DISPATCH_CONTEXT_KEYS].sort())
    for (const key of DISPATCH_CONTEXT_KEYS) {
      expect(result[key]).toBe(source[key])
    }
  })
})

describe("reapStaleDispatches", () => {
  test("removes stale entries while preserving active dispatches", () => {
    const now = Date.now()
    const entries = new Map<string, ActiveHookDispatch>([
      ["stale", activeDispatch("stale", now - 300_001)],
      ["active", activeDispatch("active", now)],
    ])

    reapStaleDispatches(entries)

    expect([...entries.keys()]).toEqual(["active"])
  })
})

describe("handleDispatchActive", () => {
  test("filters by cwd and session then sorts newest first", async () => {
    const ctx = createDispatchContext()
    ctx.activeHookDispatches.set("older", activeDispatch("older", 100, "/repo", "session-1"))
    ctx.activeHookDispatches.set("newer", activeDispatch("newer", 300, "/repo", "session-1"))
    ctx.activeHookDispatches.set(
      "other-cwd",
      activeDispatch("other-cwd", 400, "/other", "session-1")
    )
    ctx.activeHookDispatches.set(
      "other-session",
      activeDispatch("other-session", 500, "/repo", "session-2")
    )
    const url = new URL("http://daemon/dispatch/active?cwd=%2Frepo&sessionId=session-1")

    const body = await handleDispatchActive(url, ctx).json()

    expect(body.active.map((entry: ActiveHookDispatch) => entry.requestId)).toEqual([
      "newer",
      "older",
    ])
  })
})

describe("handleDispatchRoute", () => {
  test("only completes dependency advice for clients requesting the supported output version", async () => {
    const cwd = await temp.create()
    await initTestGitRepo(cwd)
    const url = new URL("http://daemon/dispatch?event=postToolUse&hookEventName=PostToolUse")
    const ctx = createDispatchContext()
    const header = "x-swiz-dispatch-output"
    for (const version of [undefined, "unknown", "agent-v1"]) {
      const response = await handleDispatchRoute(
        new Request(url, {
          method: "POST",
          headers: version ? { [header]: version } : {},
          body: JSON.stringify({
            _agent: "codex",
            cwd,
            session_id: crypto.randomUUID(),
            tool_name: "Bash",
            tool_input: { command: "corepack pnpm@12.10.1 install --offline" },
            tool_response: "ERR_PNPM_NO_OFFLINE_META Failed to resolve pinned package metadata",
          }),
        }),
        url,
        ctx
      )
      expect(response.status).toBe(200)
      const body = await response.json()
      const negotiated = version === "agent-v1"
      expect(response.headers.get(header)).toBe(negotiated ? "agent-v1" : null)
      expect(JSON.stringify(body).includes("registry-specific metadata")).toBe(negotiated)
      expect(body.hookExecutions).toBeUndefined()
      expect(body.hookSpecificOutput?.permissionDecision).toBeUndefined()
    }
  })

  test("selects the caller's Codex wire contract independently of the daemon environment", async () => {
    const priorClaude = process.env.CLAUDECODE
    process.env.CLAUDECODE = "1"
    const guard: SwizHook = {
      name: "test-native-codex-denial",
      event: "preToolUse",
      run: () => ({
        decision: "block",
        reason: "Resolve the policy requirement.",
        resolution: "human-required",
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Resolve the policy requirement.",
          denialCategory: "task-file-access",
        },
      }),
    }
    const ctx = createDispatchContext([
      { event: "preToolUse", matcher: "Bash", hooks: [{ hook: guard }] },
    ])
    const url = new URL("http://daemon/dispatch?event=preToolUse&hookEventName=PreToolUse")
    try {
      const response = await handleDispatchRoute(
        new Request(url, {
          method: "POST",
          headers: { "x-swiz-dispatch-output": "agent-v1" },
          body: JSON.stringify({
            _agent: "codex",
            cwd: await temp.create(),
            session_id: crypto.randomUUID(),
            tool_name: "Bash",
            tool_input: { command: "echo test" },
          }),
        }),
        url,
        ctx
      )
      expect(response.status).toBe(200)
      expect(response.headers.get("x-swiz-dispatch-output")).toBe("agent-v1")
      const body = await response.json()
      expect(CodexPreToolUseStdoutSchema.safeParse(body).success).toBe(true)
      expect(body.decision).toBe("block")
      expect(body.reason).toBe("Resolve the policy requirement.")
      expect(body.resolution).toBeUndefined()
      expect(body.hookSpecificOutput.denialCategory).toBeUndefined()
    } finally {
      if (priorClaude === undefined) delete process.env.CLAUDECODE
      else process.env.CLAUDECODE = priorClaude
    }
  })

  test("cancels response bookkeeping without recording late session activity", async () => {
    const ctx = createDispatchContext()
    let started!: () => void
    const parsing = new Promise<void>((resolve) => {
      started = resolve
    })
    let lateReply!: (value: {
      sessionId: string
      cwd: null
      transcriptPath: null
      toolName: null
    }) => void
    ctx.workerRuntime = new DaemonWorkerRuntime({
      enabled: true,
      transportFactory: () => ({
        request: () => {
          started()
          return new Promise((resolve) => {
            lateReply = resolve
          })
        },
        close() {},
      }),
    })
    const caller = new AbortController()
    const url = new URL("http://daemon/dispatch?event=postCompact&hookEventName=PostCompact")
    try {
      const pending = handleDispatchRoute(
        new Request(url, {
          method: "POST",
          body: JSON.stringify({ cwd: tmpdir(), session_id: "cancelled-completion" }),
          signal: caller.signal,
        }),
        url,
        ctx
      )
      await parsing
      caller.abort()
      expect((await pending).status).toBe(499)
      lateReply({
        sessionId: "cancelled-completion",
        cwd: null,
        transcriptPath: null,
        toolName: null,
      })
      await Promise.resolve()
      expect(ctx.sessionActivity.size).toBe(0)
      expect(ctx.activeHookDispatches.size).toBe(0)
      expect(serializeMetrics(ctx.globalMetrics).byEvent.postCompact).toMatchObject({
        count: 1,
        errorCount: 1,
      })
    } finally {
      ctx.workerRuntime.close()
    }
  })

  test("cancels a pending body before registering projects or executing hooks", async () => {
    const ctx = createDispatchContext()
    let registrations = 0
    ctx.registerProjectWatchers = () => {
      registrations++
    }
    const caller = new AbortController()
    let body!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller
      },
    })
    const url = new URL("http://daemon/dispatch?event=postCompact&hookEventName=PostCompact")
    const pending = handleDispatchRoute(
      new Request(url, {
        method: "POST",
        body: stream,
        signal: caller.signal,
      }),
      url,
      ctx
    )
    caller.abort()
    expect((await pending).status).toBe(499)
    body.enqueue(
      new TextEncoder().encode(JSON.stringify({ cwd: tmpdir(), session_id: "late-body" }))
    )
    body.close()
    await Promise.resolve()
    expect(registrations).toBe(0)
    expect(ctx.sessionActivity.size).toBe(0)
  })

  test("remembers the terminal of each session's latest event", async () => {
    const ctx = createDispatchContext()
    const dispatch = async (sessionId: string, terminal?: unknown, extra: object = {}) => {
      const url = new URL("http://daemon/dispatch?event=postCompact&hookEventName=PostCompact")
      const body = { cwd: tmpdir(), session_id: sessionId, _terminal: terminal, ...extra }
      const response = await handleDispatchRoute(
        new Request(url, { method: "POST", body: JSON.stringify(body) }),
        url,
        ctx
      )
      expect(response.status).toBe(200)
    }
    await dispatch("first", { app: "iterm2", name: "iTerm2", paneId: "pane" })
    await dispatch("second", { app: "ghostty", name: "Ghostty" })
    expect([...ctx.sessionTerminals]).toEqual([
      ["first", "iTerm2"],
      ["second", "Ghostty"],
    ])

    // An event that says nothing about a terminal keeps the last answer.
    await dispatch("first")
    expect(ctx.sessionTerminals.get("first")).toBe("iTerm2")
    // A guessed session ID may belong to a session in a different terminal.
    const guessed = { _inferredFields: ["session_id"] }
    await dispatch("first", { app: "apple-terminal", name: "Terminal.app" }, guessed)
    expect(ctx.sessionTerminals.get("first")).toBe("iTerm2")
    // Resumed in another terminal, then in one swiz does not recognise.
    await dispatch("first", { app: "wezterm", name: "WezTerm" })
    expect(ctx.sessionTerminals.get("first")).toBe("WezTerm")
    await dispatch("first", { app: "unknown", name: "Unknown" })
    expect(ctx.sessionTerminals.has("first")).toBe(false)
    expect(ctx.sessionTerminals.get("second")).toBe("Ghostty")
  })

  test("confirmed no-op outcomes preserve complete divergence after a pending attempt", async () => {
    const ctx = createDispatchContext()
    const sessionId = `divergence-noop-${crypto.randomUUID()}`
    const dispatch = async (event: string, tool: string, response?: unknown) => {
      const url = new URL(`http://daemon/dispatch?event=${event}`)
      await handleDispatchRoute(
        new Request(url, {
          method: "POST",
          body: JSON.stringify({
            cwd: process.cwd(),
            session_id: sessionId,
            tool_name: tool,
            tool_input: {},
            tool_response: response,
          }),
        }),
        url,
        ctx
      )
    }
    await dispatch("postToolUse", "TaskCreate", {
      structuredContent: { taskMutation: { changed: true } },
    })
    await dispatch("preToolUse", "Edit")
    for (const outcome of [
      { structuredContent: { taskMutation: { changed: false } } },
      { isError: true },
    ]) {
      await dispatch("preToolUse", "TaskUpdate")
      expect(snapshotSessionDivergence(ctx.sessionDivergence, sessionId)?.complete).toBe(false)
      await dispatch("postToolUse", "TaskUpdate", outcome)
      expect(snapshotSessionDivergence(ctx.sessionDivergence, sessionId)?.complete).toBe(true)
      expect(snapshotSessionDivergence(ctx.sessionDivergence, sessionId)?.weightedSum).toBe(1)
    }
    await dispatch("preToolUse", "TaskUpdate")
    await dispatch("postToolUse", "TaskUpdate", {})
    expect(snapshotSessionDivergence(ctx.sessionDivergence, sessionId)?.complete).toBe(false)
  })

  test("task attempts and unsuccessful outcomes never reset weighted telemetry", async () => {
    const ctx = createDispatchContext()
    const sessionId = `divergence-${crypto.randomUUID()}`
    const dispatch = async (event: string, tool: string, response?: unknown) => {
      const url = new URL(`http://daemon/dispatch?event=${event}`)
      const result = await handleDispatchRoute(
        new Request(url, {
          method: "POST",
          body: JSON.stringify({
            cwd: process.cwd(),
            session_id: sessionId,
            tool_name: tool,
            tool_input: { subject: "Attempt" },
            tool_response: response,
          }),
        }),
        url,
        ctx
      )
      expect(result.status).toBe(200)
    }
    await dispatch("preToolUse", "Edit")
    await dispatch("preToolUse", "mcp__swiz__TaskCreate")
    expect(ctx.sessionDivergence.get(sessionId)?.weightedSum).toBe(1)
    for (const response of [
      { isError: true },
      {},
      { structuredContent: { taskMutation: { changed: false } } },
    ]) {
      await dispatch("postToolUse", "mcp__swiz__TaskUpdate", response)
      expect(ctx.sessionDivergence.get(sessionId)?.weightedSum).toBe(1)
    }
    await dispatch("postToolUse", "mcp__swiz__TaskCreate", {
      structuredContent: { taskMutation: { changed: true } },
    })
    expect(ctx.sessionDivergence.get(sessionId)?.weightedSum).toBe(0)
    expect(ctx.sessionDivergence.get(sessionId)?.complete).toBe(true)
    expect(ctx.sessionToolCalls.get(sessionId)).toHaveLength(2)
  })

  test("injects one shared transcript summary across concurrent requests", async () => {
    let releaseBuild!: () => void
    const buildGate = new Promise<void>((resolve) => {
      releaseBuild = resolve
    })
    let buildCalls = 0
    const sessionLine = JSON.stringify({ type: "user", message: { content: "current" } })
    const transcriptIndex = new TranscriptIndexCache({
      readMetadata: () => Promise.resolve({ mtimeMs: 123, size: sessionLine.length }),
      async buildIndex(_path, _size, mtimeMs) {
        buildCalls++
        await buildGate
        return {
          summary: {
            toolNames: [],
            toolCallCount: 0,
            bashCommands: [],
            skillInvocations: [],
            readFiles: [],
            writtenFiles: [],
            hasGitPush: false,
            sessionLines: [sessionLine],
            sessionDurationMs: 0,
            successfulTestRuns: 0,
            lastVerificationTime: null,
            sessionScope: "trivial",
          },
          blockedToolUseIds: [],
          mtimeMs,
          size: _size,
          computedAt: Date.now(),
        }
      },
    })
    const observedSummaries: Array<Record<string, any> | undefined> = []
    const observedSessionLines: string[][] = []
    const observer: SwizHook = {
      name: "test-transcript-summary-observer",
      event: "preToolUse",
      matcher: "Bash",
      async run(input) {
        observedSummaries.push(
          (input as Record<string, any>)._transcriptSummary as Record<string, any> | undefined
        )
        observedSessionLines.push(
          await resolveSessionLines(input as Record<string, any>, "/mock/summary.jsonl")
        )
        return {}
      },
    }
    const ctx = createDispatchContext([
      { event: "preToolUse", matcher: "Bash", hooks: [{ hook: observer }] },
    ])
    ctx.transcriptIndex = transcriptIndex
    const url = new URL("http://daemon/dispatch?event=preToolUse&hookEventName=PreToolUse")
    const request = () =>
      new Request(url, {
        method: "POST",
        body: JSON.stringify({
          cwd: process.cwd(),
          session_id: "summary-concurrency",
          transcript_path: "/mock/summary.jsonl",
          tool_name: "Bash",
          tool_input: { command: "true" },
        }),
      })

    const pending = [
      handleDispatchRoute(request(), url, ctx),
      handleDispatchRoute(request(), url, ctx),
    ]
    await Promise.resolve()
    releaseBuild()
    const responses = await Promise.all(pending)

    expect(responses.every((response) => response.status === 200)).toBe(true)
    expect(buildCalls).toBe(1)
    expect(observedSummaries).toHaveLength(2)
    expect(observedSummaries.every((summary) => summary?.sessionLines.length === 0)).toBe(true)
    expect(observedSessionLines.every((lines) => lines[0] === sessionLine)).toBe(true)
  })

  test("resolves repository capability through the daemon cache", async () => {
    const ctx = createDispatchContext()
    let cacheCalls = 0
    ctx.repositoryCapabilityCache = {
      get: async (cwd: string) => {
        cacheCalls++
        return {
          canonicalRoot: cwd,
          repoKey: "daemon-cache-test",
          isRepo: true,
          repoSlug: "owner/repo",
          hasGhCli: true,
          resolvedAt: Date.now(),
        }
      },
    } as unknown as DispatchRoutesContext["repositoryCapabilityCache"]
    const url = new URL(
      "http://daemon/dispatch?event=nonexistentEvent&hookEventName=NonexistentEvent"
    )
    const response = await handleDispatchRoute(
      new Request(url, {
        method: "POST",
        body: JSON.stringify({ cwd: process.cwd(), session_id: "capability-cache-test" }),
      }),
      url,
      ctx
    )

    expect(response.status).toBe(200)
    expect(cacheCalls).toBe(1)
  })

  test("records full-path route and stage distributions", async () => {
    const syncHook: SwizHook = {
      name: "test-metrics-sync",
      event: "preToolUse",
      matcher: "Bash",
      run: () => ({}),
    }
    const asyncHook: SwizHook = {
      name: "test-metrics-async",
      event: "preToolUse",
      matcher: "Bash",
      async: true,
      async run() {
        return {}
      },
    }
    const ctx = createDispatchContext([
      {
        event: "preToolUse",
        matcher: "Bash",
        hooks: [{ hook: syncHook }, { hook: asyncHook }],
      },
    ])
    const url = new URL("http://daemon/dispatch?event=preToolUse&hookEventName=PreToolUse")
    const response = await handleDispatchRoute(
      new Request(url, {
        method: "POST",
        body: JSON.stringify({
          cwd: process.cwd(),
          session_id: "metrics-stage-test",
          tool_name: "Bash",
          tool_input: { command: "true" },
          _swizTiming: { cliBootstrapMs: 12 },
        }),
      }),
      url,
      ctx
    )

    expect(response.status).toBe(200)
    const event = serializeMetrics(ctx.globalMetrics).byEvent.preToolUse
    expect(event).toMatchObject({ count: 1, errorCount: 0, timeoutCount: 0, maxHookCount: 2 })
    const route = event?.routes.preToolUse
    expect(route?.stages).toEqual(
      expect.objectContaining({
        cliBootstrap: expect.objectContaining({ count: 1, minMs: 12 }),
        capture: expect.objectContaining({ count: 1 }),
        repository: expect.objectContaining({ count: 1 }),
        replay: expect.objectContaining({ count: 1 }),
        manifest: expect.objectContaining({ count: 1 }),
        enrichment: expect.objectContaining({ count: 1 }),
        syncHooks: expect.objectContaining({ count: 1 }),
        asyncHooks: expect.objectContaining({ count: 1 }),
        persistence: expect.objectContaining({ count: 1 }),
      })
    )
    expect(ctx.projectMetrics.get(process.cwd())?.dispatches.get("preToolUse")?.count).toBe(1)
  })

  test("maps invalid dispatch payloads to a structured 400 response", async () => {
    const url = new URL("http://daemon/dispatch?event=preToolUse&hookEventName=PreToolUse")
    const response = await handleDispatchRoute(
      new Request(url, {
        method: "POST",
        headers: { "x-swiz-dispatch-output": "agent-v1" },
        body: "not-json{{{",
      }),
      url,
      createDispatchContext()
    )
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(response.headers.get("x-swiz-dispatch-output")).toBeNull()
    expect(body.error).toBe(
      'Invalid dispatch payload for event "preToolUse": stdin must be valid JSON resolving to an object record'
    )
    expect(body.issues).toBeArray()
    expect(body.issues).not.toHaveLength(0)
  })

  test("fails open for malformed lifecycle payloads", async () => {
    const ctx = createDispatchContext()
    const url = new URL("http://daemon/dispatch?event=taskCreated&hookEventName=TaskCreated")
    const response = await handleDispatchRoute(
      new Request(url, {
        method: "POST",
        body: JSON.stringify({
          cwd: process.cwd(),
          session_id: "session-1",
          hook_event_name: "TaskCreated",
        }),
      }),
      url,
      ctx
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({})
    expect(ctx.lifecycleTaskRegistry.size).toBe(0)
  })

  test("suppresses repeated non-blocking hook messages", async () => {
    const allowHook: SwizHook = {
      name: "test-repeated-allow-message",
      event: "preToolUse",
      matcher: "Bash",
      run: () => ({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason: "Repeated daemon hint",
        },
      }),
    }
    const ctx = createDispatchContext([
      {
        event: "preToolUse",
        matcher: "Bash",
        hooks: [{ hook: allowHook }],
      },
    ])
    const url = new URL("http://daemon/dispatch?event=preToolUse&hookEventName=PreToolUse")
    const request = () =>
      new Request(url, {
        method: "POST",
        body: JSON.stringify({
          // Not process.cwd(): the checkout's live .swiz project-state notices would prefix the
          // first message and make the "repeated" hint look new.
          cwd: tmpdir(),
          tool_name: "Bash",
          tool_input: { command: "echo ok" },
          session_id: "dispatch-route-dedupe",
          _env: { CODEX_THREAD_ID: "dispatch-route-dedupe" },
        }),
      })

    const first = await handleDispatchRoute(request(), url, ctx).then((response) => response.json())
    const second = await handleDispatchRoute(request(), url, ctx).then((response) =>
      response.json()
    )
    // The first captured call can add session-age context on the next dispatch.
    // Once that context stabilizes, the following call must stay quiet too.
    const third = await handleDispatchRoute(request(), url, ctx).then((response) => response.json())

    expect(first.hookSpecificOutput?.additionalContext).toContain("Repeated daemon hint")
    if (second.hookSpecificOutput?.additionalContext !== undefined) {
      expect(second.hookSpecificOutput.additionalContext).toContain("Session phase:")
    }
    expect(third.systemMessage).toBeUndefined()
    expect(third.hookSpecificOutput?.additionalContext).toBeUndefined()
  })
})

describe("advisory recurrence", () => {
  const payload = { cwd: "/repo", session_id: "session-a", tool_name: "Edit" }
  const context = () => ({ recentHookAllowMessages: new CappedMap<string, string>(128) })
  const allow = (text: string): Record<string, any> => ({
    systemMessage: text,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      additionalContext: text,
      updatedInput: { preserved: true },
    },
  })
  const suppress = (
    ctx: ReturnType<typeof context>,
    response: Record<string, any>,
    input: Record<string, unknown> = payload,
    event = "preToolUse"
  ) => {
    maybeSuppressDuplicateAllowMessage(ctx, input, event, event, response)
    return response
  }

  test("suppresses identical advice across sequential tools without changing the decision or input", () => {
    const ctx = context()
    expect(suppress(ctx, allow("Re-read src/shared.ts.")).systemMessage).toBeDefined()
    const repeated = suppress(ctx, allow("Re-read src/shared.ts."), {
      ...payload,
      tool_name: "Write",
    })
    expect(repeated.systemMessage).toBeUndefined()
    expect(repeated.hookSpecificOutput.additionalContext).toBeUndefined()
    expect(repeated.hookSpecificOutput.permissionDecision).toBe("allow")
    expect(repeated.hookSpecificOutput.updatedInput).toEqual({ preserved: true })
    expect(suppress(ctx, allow("Re-read src/other.ts.")).systemMessage).toContain("src/other.ts")
  })

  // #963: stripping the repeated text used to leave `permissionDecision: "allow"` behind, and a
  // bare allow tells Claude Code to skip the permission prompt for a call nobody approved.
  test("drops the whole envelope when a repeat leaves only a bare allow", () => {
    const ctx = context()
    const bareAllow = (text: string): Record<string, any> => ({
      systemMessage: text,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        permissionDecisionReason: text,
        additionalContext: text,
      },
    })
    suppress(ctx, bareAllow("Tasks: 1 in_progress, 1 pending."))
    const repeated = suppress(ctx, bareAllow("Tasks: 1 in_progress, 1 pending."))
    expect(repeated).toEqual({})
  })

  test("drops a repeated context-only envelope instead of leaving the event name alone", () => {
    const ctx = context()
    const advisory = (text: string): Record<string, any> => ({
      systemMessage: text,
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text },
    })
    suppress(ctx, advisory("Tasks: 1 in_progress, 1 pending."))
    expect(suppress(ctx, advisory("Tasks: 1 in_progress, 1 pending."))).toEqual({})
  })

  test("strips standing advice across events while keeping changed status in both output fields", () => {
    const ctx = context()
    const guidance = buildConcurrentWorkGuidance()
    const first = suppress(ctx, allow(`One peer file.\n${guidance}`))
    expect(first.systemMessage).toContain(guidance)
    expect(first.hookSpecificOutput.additionalContext).toContain(guidance)
    const changed = suppress(ctx, allow(`Two peer files.\n${guidance}`), payload, "postToolUse")
    expect(changed.systemMessage).toBe("Two peer files.")
    expect(changed.hookSpecificOutput.additionalContext).toBe("Two peer files.")
  })

  test("new peer edits are visible while identical overlap warnings stay quiet", () => {
    const ctx = context()
    const first = buildConcurrentFileEditGuidance("src/shared.ts", "2026-09-11T12:00:00.000Z")
    suppress(ctx, allow(first))
    expect(suppress(ctx, allow(first)).systemMessage).toBeUndefined()
    const changed = buildConcurrentFileEditGuidance("src/shared.ts", "2026-09-11T12:01:00.000Z")
    const result = suppress(ctx, allow(changed))
    expect(result.systemMessage).toContain("12:01:00")
    expect(result.systemMessage).toContain("Re-read src/shared.ts immediately before editing")
    expect(result.systemMessage).not.toContain("Don't panic")
  })

  test("does not share guidance history between projects or sessions", () => {
    const ctx = context()
    const guidance = buildConcurrentWorkGuidance()
    suppress(ctx, allow(guidance))
    for (const input of [
      { ...payload, cwd: "/other" },
      { ...payload, session_id: "session-b" },
    ]) {
      expect(suppress(ctx, allow(guidance), input).systemMessage).toBe(guidance)
    }
  })

  test("does not suppress when project or session identity is missing", () => {
    const ctx = context()
    for (const input of [{ cwd: "/repo" }, { session_id: "session-a" }, {}]) {
      for (let i = 0; i < 2; i++) {
        expect(suppress(ctx, allow("Guidance"), input).systemMessage).toBe("Guidance")
      }
    }
    expect(ctx.recentHookAllowMessages.size).toBe(0)
  })

  test("preserves every deny, ask, error and stop response, including its remedy", () => {
    const ctx = context()
    const text = `Resolve the conflict.\n${buildConcurrentWorkGuidance()}`
    suppress(ctx, allow(text))
    for (const response of [
      { ...allow(text), decision: "block" },
      { ...allow(text), continue: false },
      { ...allow(text), error: "Hook failed" },
      { ...allow(text), ok: false },
      { ...allow(text), isError: true },
      {
        ...allow(text),
        hookSpecificOutput: { ...allow(text).hookSpecificOutput, permissionDecision: "deny" },
      },
      {
        ...allow(text),
        hookSpecificOutput: { ...allow(text).hookSpecificOutput, permissionDecision: "ask" },
      },
    ]) {
      for (let i = 0; i < 2; i++) {
        const copy = structuredClone(response)
        expect(suppress(ctx, copy)).toEqual(response)
      }
    }
    for (const event of ["stop", "subagentStop"]) {
      for (let i = 0; i < 2; i++)
        expect(suppress(ctx, allow(text), payload, event)).toEqual(allow(text))
    }
  })

  test("refreshes advice on session start and compaction without clearing another session", () => {
    const ctx = context()
    const guidance = buildConcurrentWorkGuidance()
    const other = { ...payload, session_id: "session-b" }
    suppress(ctx, allow(guidance))
    suppress(ctx, allow(guidance), other)
    suppress(ctx, {}, { ...payload, source: "compact" }, "sessionStart")
    expect(suppress(ctx, allow(guidance)).systemMessage).toBe(guidance)
    expect(suppress(ctx, allow(guidance), other).systemMessage).toBeUndefined()
  })
})

describe("prepareLifecycleTaskDispatch", () => {
  test("tracks create/complete at the daemon boundary and injects Stop snapshots", async () => {
    const ctx = createDispatchContext()
    const projectCwd = process.cwd()
    const created = {
      cwd: projectCwd,
      session_id: "session-1",
      hook_event_name: "TaskCreated",
      task_id: "task-1",
      task_subject: "Compile assets",
      task_description: "Build the production bundle",
      teammate_name: "worker-a",
      team_name: "frontend",
    }

    expect(await prepareLifecycleTaskDispatch(ctx, "taskCreated", created)).toEqual({
      failOpen: false,
      payloadChanged: false,
    })

    const stopPayload: Record<string, unknown> = {
      cwd: projectCwd,
      session_id: "session-1",
      hook_event_name: "Stop",
    }
    expect(await prepareLifecycleTaskDispatch(ctx, "stop", stopPayload)).toEqual({
      failOpen: false,
      payloadChanged: true,
      advisory: expect.stringContaining("task-1: Compile assets"),
    })
    expect(stopPayload[ACTIVE_LIFECYCLE_TASKS_PAYLOAD_KEY]).toEqual([
      expect.objectContaining({
        taskId: "task-1",
        subject: "Compile assets",
        description: "Build the production bundle",
        teammateName: "worker-a",
        teamName: "frontend",
      }),
    ])

    expect(
      await prepareLifecycleTaskDispatch(ctx, "taskCompleted", {
        ...created,
        hook_event_name: "TaskCompleted",
      })
    ).toEqual({ failOpen: false, payloadChanged: false })
    expect(ctx.lifecycleTaskRegistry.size).toBe(0)
  })

  test("clears the matching project/session on sessionEnd", async () => {
    const ctx = createDispatchContext()
    const payload = {
      cwd: process.cwd(),
      session_id: "session-1",
      hook_event_name: "TaskCreated",
      task_id: "task-1",
      task_subject: "Compile assets",
    }
    await prepareLifecycleTaskDispatch(ctx, "taskCreated", payload)

    expect(
      await prepareLifecycleTaskDispatch(ctx, "sessionEnd", {
        cwd: process.cwd(),
        session_id: "session-1",
        hook_event_name: "SessionEnd",
      })
    ).toEqual({ failOpen: false, payloadChanged: false })
    expect(ctx.lifecycleTaskRegistry.size).toBe(0)
  })

  test("surfaces the lifecycle advisory through the full daemon Stop response", async () => {
    const ctx = createDispatchContext([
      { event: "taskCreated", hooks: [] },
      { event: "stop", hooks: [{ hook: stopLifecycleTasks }] },
    ])
    const projectCwd = process.cwd()
    const createUrl = new URL("http://daemon/dispatch?event=taskCreated&hookEventName=TaskCreated")
    await handleDispatchRoute(
      new Request(createUrl, {
        method: "POST",
        body: JSON.stringify({
          cwd: projectCwd,
          session_id: "session-advisory",
          hook_event_name: "TaskCreated",
          task_id: "task-1",
          task_subject: "Compile assets",
        }),
      }),
      createUrl,
      ctx
    )

    const stopUrl = new URL("http://daemon/dispatch?event=stop&hookEventName=Stop")
    const response = await handleDispatchRoute(
      new Request(stopUrl, {
        method: "POST",
        body: JSON.stringify({
          cwd: projectCwd,
          session_id: "session-advisory",
          hook_event_name: "Stop",
        }),
      }),
      stopUrl,
      ctx
    )
    const body = (await response.json()) as Record<string, unknown>

    expect(response.status).toBe(200)
    expect(body.continue).toBe(true)
    expect(body.reason).toEqual(expect.stringContaining("task-1: Compile assets"))
    expect(body.systemMessage).toEqual(expect.stringContaining("advisory only"))
  })

  test("dispatching more than maxEntries unique sessions bounds task-cache lifecycles", async () => {
    const taskStateCache = new TaskStateCache({ maxEntries: 2 })
    const ctx = {
      ...createDispatchContext([{ event: "taskCreated", hooks: [] }]),
      taskStateCache,
    }

    const projectCwd = process.cwd()
    const url = new URL("http://daemon/dispatch?event=taskCreated&hookEventName=TaskCreated")

    for (let i = 1; i <= 4; i++) {
      await handleDispatchRoute(
        new Request(url, {
          method: "POST",
          body: JSON.stringify({
            cwd: projectCwd,
            session_id: `session-dispatch-bound-${i}`,
            hook_event_name: "TaskCreated",
            task_id: `task-${i}`,
            task_subject: `Task subject ${i}`,
          }),
        }),
        url,
        ctx
      )
    }

    // Even though 4 unique sessions were dispatched, at most maxEntries (2) are retained
    expect(taskStateCache.trackedCount).toBe(2)
    expect(taskStateCache.trackedSessions()).toEqual([
      "session-dispatch-bound-3",
      "session-dispatch-bound-4",
    ])
    taskStateCache.close()
  })
})
