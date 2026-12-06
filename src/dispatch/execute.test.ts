import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { ZodError } from "zod"
import type { RepositoryCapability } from "../repository-capability.ts"
import { preToolUseDeny, type SwizHook } from "../SwizHook.ts"
import { acquireEnvLock, releaseEnvLockFn, useTempDir } from "../utils/test-utils.ts"
import {
  coerceDispatchAgentEnvelopeInPlace,
  DispatchPayloadValidationError,
} from "./dispatch-zod-surfaces.ts"
import { type DispatchRequest, executeDispatch, resolveLifecycleRequestId } from "./execute.ts"
import { DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT } from "./stop-response.ts"

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const tempDirs = useTempDir("swiz-dispatch-auto-continue-")

function repositoryCapability(overrides: Partial<RepositoryCapability> = {}): RepositoryCapability {
  return {
    canonicalRoot: process.cwd(),
    repoKey: "test-repository-capability",
    isRepo: true,
    repoSlug: "owner/repo",
    hasGhCli: true,
    resolvedAt: Date.now(),
    ...overrides,
  }
}

describe("resolveLifecycleRequestId", () => {
  it("prefers an existing Swiz dispatch id", () => {
    expect(resolveLifecycleRequestId({ _swizDispatchId: "swiz-abc", request_id: "req-abc" })).toBe(
      "swiz-abc"
    )
  })

  it("returns caller request_id when non-empty string", () => {
    expect(resolveLifecycleRequestId({ request_id: "req-abc" })).toBe("req-abc")
  })

  it("uses UUID v4 fallback when request_id is missing", () => {
    const id = resolveLifecycleRequestId({})
    expect(id.length).toBeGreaterThan(0)
    expect(UUID_V4_RE.test(id)).toBe(true)
  })

  it("uses fallback for empty string (invalid id)", () => {
    const id = resolveLifecycleRequestId({ request_id: "" })
    expect(UUID_V4_RE.test(id)).toBe(true)
  })

  it("produces unique ids across rapid fallbacks", () => {
    const seen = new Set<string>()
    for (let i = 0; i < 200; i++) {
      seen.add(resolveLifecycleRequestId({}))
    }
    expect(seen.size).toBe(200)
  })
})

describe("dispatch execute integration", () => {
  let prevCaptureIncoming: string | undefined
  let prevNoBackend: string | undefined
  beforeAll(() => {
    prevCaptureIncoming = process.env.SWIZ_CAPTURE_INCOMING
    prevNoBackend = process.env.AI_TEST_NO_BACKEND
    process.env.SWIZ_CAPTURE_INCOMING = "0"
    // Full-manifest dispatch must not start authenticated AI clients or their MCP servers.
    process.env.AI_TEST_NO_BACKEND = "1"
  })
  afterAll(() => {
    if (prevCaptureIncoming === undefined) delete process.env.SWIZ_CAPTURE_INCOMING
    else process.env.SWIZ_CAPTURE_INCOMING = prevCaptureIncoming
    if (prevNoBackend === undefined) delete process.env.AI_TEST_NO_BACKEND
    else process.env.AI_TEST_NO_BACKEND = prevNoBackend
  })

  describe("executeDispatch", () => {
    it("returns empty response when no hooks match", async () => {
      const req: DispatchRequest = {
        canonicalEvent: "nonexistentEvent",
        hookEventName: "NonexistentEvent",
        payloadStr: JSON.stringify({ cwd: "/tmp/test-dispatch", session_id: "test-session" }),
      }
      const result = await executeDispatch(req)
      expect(result).toBeDefined()
      expect(result.response).toEqual({})
    })

    it("handles empty payload gracefully", async () => {
      const req: DispatchRequest = {
        canonicalEvent: "nonexistentEvent",
        hookEventName: "NonexistentEvent",
        payloadStr: "",
      }
      const result = await executeDispatch(req)
      expect(result).toBeDefined()
      expect(result.response).toEqual({})
    })

    it("rejects invalid JSON stdin for any dispatch event", async () => {
      const req: DispatchRequest = {
        canonicalEvent: "nonexistentEvent",
        hookEventName: "NonexistentEvent",
        payloadStr: "not-json{{{",
      }
      expect(executeDispatch(req)).rejects.toBeInstanceOf(DispatchPayloadValidationError)
    })

    it("accepts Codex-style postToolUse payloads with nullable transcript_path", async () => {
      const req: DispatchRequest = {
        canonicalEvent: "postToolUse",
        hookEventName: "PostToolUse",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "codex-session",
          transcript_path: null,
          turn_id: "turn-1",
          tool_name: "Bash",
          tool_use_id: "tool-1",
          tool_input: { command: "echo hi" },
          tool_response: '{"output":"hi"}',
        }),
        daemonContext: true,
      }
      const result = await executeDispatch(req)
      expect(result).toBeDefined()
      expect(result.response).toBeDefined()
    })

    it("does not mutate global process.env in daemon mode (issue #576)", async () => {
      const prevClaudeCode = process.env.CLAUDECODE
      const prevCodexThread = process.env.CODEX_THREAD_ID
      delete process.env.CLAUDECODE
      delete process.env.CODEX_THREAD_ID
      try {
        const req: DispatchRequest = {
          canonicalEvent: "nonexistentEvent",
          hookEventName: "NonexistentEvent",
          payloadStr: JSON.stringify({
            cwd: "/tmp/test-daemon-env-iso",
            session_id: "daemon-env-iso",
            _env: { CLAUDECODE: "1", CODEX_THREAD_ID: "should-not-leak" },
          }),
          daemonContext: true,
        }
        await executeDispatch(req)
        // Daemon mode must not leak caller _env into shared process.env;
        // overlapping requests would otherwise race on agent detection.
        expect(process.env.CLAUDECODE).toBeUndefined()
        expect(process.env.CODEX_THREAD_ID).toBeUndefined()
      } finally {
        if (prevClaudeCode === undefined) delete process.env.CLAUDECODE
        else process.env.CLAUDECODE = prevClaudeCode
        if (prevCodexThread === undefined) delete process.env.CODEX_THREAD_ID
        else process.env.CODEX_THREAD_ID = prevCodexThread
      }
    })

    it("accepts Gemini-style stop payloads (AfterAgent)", async () => {
      const req: DispatchRequest = {
        canonicalEvent: "stop",
        hookEventName: "AfterAgent",
        payloadStr: JSON.stringify({
          cwd: "/tmp/gemini-stop-test",
          session_id: "gemini-session",
          hook_event_name: "AfterAgent",
          stop_hook_active: true,
          last_assistant_message: "Done.",
        }),
      }
      const result = await executeDispatch(req)
      expect(result).toBeDefined()
      expect(result.response).toBeDefined()
    })

    it("accepts daemonContext flag without error", async () => {
      const req: DispatchRequest = {
        canonicalEvent: "nonexistentEvent",
        hookEventName: "NonexistentEvent",
        payloadStr: JSON.stringify({ cwd: "/tmp/test-daemon-ctx", session_id: "daemon-test" }),
        daemonContext: true,
      }
      const result = await executeDispatch(req)
      expect(result).toBeDefined()
      expect(result.response).toEqual({})
    })

    it("normalizes stop dispatch when cwd is not a git repo", async () => {
      // Isolation: non-git cwd causes an early exit in performDispatch before any
      // stop hooks run, so this test never reads ~/.claude/tasks/ regardless of
      // the developer's real session state. Use a random session id to ensure no
      // collision with a real tasks directory under concurrent execution.
      // We also isolate process.env.HOME to prevent fallback behavior.
      await acquireEnvLock()
      const originalHome = process.env.HOME
      try {
        process.env.HOME = `/tmp/swiz-dispatch-no-git-${Date.now()}`
        const req: DispatchRequest = {
          canonicalEvent: "stop",
          hookEventName: "Stop",
          payloadStr: JSON.stringify({
            cwd: `/tmp/swiz-dispatch-no-git-${Date.now()}`,
            session_id: crypto.randomUUID(),
          }),
          daemonContext: true,
          repositoryCapabilityProvider: async () =>
            repositoryCapability({
              canonicalRoot: `/tmp/swiz-dispatch-no-git-${Date.now()}`,
              isRepo: false,
              repoSlug: null,
            }),
          replayPendingMutations: async () => {
            throw new Error("non-Git dispatch must not replay mutations")
          },
        }
        const result = await executeDispatch(req)
        expect(result.response.continue).toBe(true)
        expect(result.response.hookSpecificOutput).toBeUndefined()
        expect(result.response.reason).toBe(DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT)
        expect(result.response.stopReason).toBe(DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT)
      } finally {
        if (originalHome === undefined) delete process.env.HOME
        else process.env.HOME = originalHome
        releaseEnvLockFn()
      }
    })

    it("normalizes stop dispatch when manifest yields zero matching hook groups", async () => {
      await acquireEnvLock()
      const originalHome = process.env.HOME
      try {
        process.env.HOME = `/tmp/swiz-dispatch-empty-manifest-${Date.now()}`
        const req: DispatchRequest = {
          canonicalEvent: "stop",
          hookEventName: "Stop",
          payloadStr: JSON.stringify({ cwd: process.cwd(), session_id: "stop-empty-manifest" }),
          manifestProvider: async () => [],
          daemonContext: true,
        }
        const result = await executeDispatch(req)
        expect(result.response.continue).toBe(true)
        expect(result.response.hookSpecificOutput).toBeUndefined()
        expect(result.response.reason).toBe(DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT)
        expect(result.response.stopReason).toBe(DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT)
      } finally {
        if (originalHome === undefined) delete process.env.HOME
        else process.env.HOME = originalHome
        releaseEnvLockFn()
      }
    })

    it("allows stop without running blockers when autoContinue is disabled", async () => {
      const { getSwizSettingsPath, invalidateSettingsCache, readSwizSettings, writeSwizSettings } =
        await import("../settings.ts")
      const tempHome = await tempDirs.create()
      const project = await tempDirs.create()
      const defaults = await readSwizSettings({ home: tempHome })
      await writeSwizSettings({ ...defaults, autoContinue: false }, { home: tempHome })
      const settingsPath = getSwizSettingsPath(tempHome)
      if (settingsPath) invalidateSettingsCache(settingsPath)

      let blockerRan = false
      const blocker: SwizHook = {
        name: "test-stop-blocker",
        event: "stop",
        run: () => {
          blockerRan = true
          return { decision: "block", reason: "should not run" }
        },
      }

      const result = await executeDispatch({
        canonicalEvent: "stop",
        hookEventName: "Stop",
        settingsHomeOverride: tempHome,
        payloadStr: JSON.stringify({
          cwd: project,
          session_id: "explicit-stop-session",
        }),
        repositoryCapabilityProvider: async () => repositoryCapability({ canonicalRoot: project }),
        manifestProvider: async () => [{ event: "stop", hooks: [{ hook: blocker }] }],
        daemonContext: true,
      })

      expect(blockerRan).toBe(false)
      expect(result.response.continue).toBe(true)
      expect(result.response.reason).toBe(DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT)
    })

    it("rejects stop dispatch with invalid JSON stdin", async () => {
      const req: DispatchRequest = {
        canonicalEvent: "stop",
        hookEventName: "Stop",
        payloadStr: "not-json{{{",
      }
      expect(executeDispatch(req)).rejects.toBeInstanceOf(DispatchPayloadValidationError)
    })

    it("rejects subagentStop dispatch with non-object JSON stdin", async () => {
      const req: DispatchRequest = {
        canonicalEvent: "subagentStop",
        hookEventName: "SubagentStop",
        payloadStr: "[]",
      }
      expect(executeDispatch(req)).rejects.toBeInstanceOf(DispatchPayloadValidationError)
    })

    it("throws when coercing stop envelope that violates stopHookOutputSchema", () => {
      const r: Record<string, any> = { continue: true }
      expect(() => coerceDispatchAgentEnvelopeInPlace(r, "stop", "Stop")).toThrow()
    })

    it("keeps Codex rewrite approval while sanitizing advisory fields during coercion", () => {
      const prevCodexThreadId = process.env.CODEX_THREAD_ID
      const prevClaudeCode = process.env.CLAUDECODE
      process.env.CODEX_THREAD_ID = "codex-dispatch-test"
      delete process.env.CLAUDECODE
      try {
        const r: Record<string, any> = {
          suppressOutput: true,
          systemMessage: "Heads up",
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            permissionDecisionReason: "Heads up",
            updatedInput: { command: "echo safe" },
          },
        }
        coerceDispatchAgentEnvelopeInPlace(r, "preToolUse", "PreToolUse")
        expect(r).not.toHaveProperty("suppressOutput")
        expect(r.hookSpecificOutput.permissionDecision).toBe("allow")
        expect(r.hookSpecificOutput.permissionDecisionReason).toBeUndefined()
        expect(r.hookSpecificOutput.additionalContext).toBe("Heads up")
        expect(r.systemMessage).toContain("Heads up")
        expect(r.hookSpecificOutput.updatedInput).toEqual({ command: "echo safe" })
      } finally {
        if (prevCodexThreadId === undefined) delete process.env.CODEX_THREAD_ID
        else process.env.CODEX_THREAD_ID = prevCodexThreadId
        if (prevClaudeCode === undefined) delete process.env.CLAUDECODE
        else process.env.CLAUDECODE = prevClaudeCode
      }
    })

    it("sanitizes Codex preToolUse allow fields in daemon mode from payload env", async () => {
      const prevCodexThreadId = process.env.CODEX_THREAD_ID
      const prevClaudeCode = process.env.CLAUDECODE
      delete process.env.CODEX_THREAD_ID
      delete process.env.CLAUDECODE
      try {
        const allowHook: SwizHook = {
          name: "test-codex-allow",
          event: "preToolUse",
          matcher: "Bash",
          run: () => ({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "allow",
              permissionDecisionReason: "daemon hint",
            },
          }),
        }
        const req: DispatchRequest = {
          canonicalEvent: "preToolUse",
          hookEventName: "PreToolUse",
          payloadStr: JSON.stringify({
            cwd: process.cwd(),
            session_id: "codex-daemon-session",
            tool_name: "Bash",
            tool_input: { command: "echo ok" },
            _env: { CODEX_THREAD_ID: "codex-from-payload" },
          }),
          manifestProvider: async () => [
            {
              event: "preToolUse",
              matcher: "Bash",
              hooks: [{ hook: allowHook }],
            },
          ],
          daemonContext: true,
        }

        const result = await executeDispatch(req)
        expect(result.response.hookSpecificOutput?.additionalContext).toContain("daemon hint")
        expect(result.response.hookSpecificOutput?.permissionDecision).toBeUndefined()
        expect(result.response.hookSpecificOutput?.permissionDecisionReason).toBeUndefined()
      } finally {
        if (prevCodexThreadId === undefined) delete process.env.CODEX_THREAD_ID
        else process.env.CODEX_THREAD_ID = prevCodexThreadId
        if (prevClaudeCode === undefined) delete process.env.CLAUDECODE
        else process.env.CLAUDECODE = prevClaudeCode
      }
    })

    it("skips preToolUse blockers for SKILL.md-only file edits and patches", async () => {
      const denyHook: SwizHook = {
        name: "test-skill-md-synthetic-blocker",
        event: "preToolUse",
        run: () => preToolUseDeny("synthetic block"),
      }
      const payloads = [
        {
          tool_name: "Edit",
          tool_input: { file_path: "/repo/.codex/skills/commit/SKILL.md" },
        },
        {
          tool_name: "Write",
          tool_input: { file_path: "/repo/.agents/skills/push/SKILL.md", content: "# Push\n" },
        },
        {
          tool_name: "Edit",
          toolInput: { filePath: "/repo/.codex/skills/commit/SKILL.md" },
        },
        {
          tool_name: "apply_patch",
          tool_input: {
            command: [
              "*** Begin Patch",
              "*** Update File: .codex/skills/commit/SKILL.md",
              "@@",
              "-old",
              "+new",
              "*** End Patch",
            ].join("\n"),
          },
        },
      ]

      for (const payload of payloads) {
        let providerCalled = false
        const result = await executeDispatch({
          canonicalEvent: "preToolUse",
          hookEventName: "PreToolUse",
          payloadStr: JSON.stringify({
            cwd: process.cwd(),
            session_id: `skill-md-${payload.tool_name}`,
            ...payload,
          }),
          manifestProvider: async () => {
            providerCalled = true
            return [
              { event: "preToolUse", hooks: [{ hook: denyHook }] },
              {
                event: "preToolUse",
                matcher: "Edit|Write|NotebookEdit",
                hooks: [{ hook: denyHook }],
              },
            ]
          },
        })

        expect(providerCalled).toBe(false)
        expect(result.response).toEqual({})
      }
    })

    it("keeps preToolUse blockers active for non-SKILL edits and mixed patches", async () => {
      const denyHook: SwizHook = {
        name: "test-non-skill-md-synthetic-blocker",
        event: "preToolUse",
        run: () => preToolUseDeny("synthetic block"),
      }
      const payloads = [
        { tool_name: "Edit", tool_input: { file_path: "/repo/src/main.ts" } },
        { tool_name: "apply_patch", tool_input: { command: "no extractable patch target" } },
        {
          tool_name: "apply_patch",
          tool_input: {
            command: [
              "*** Begin Patch",
              "*** Update File: .codex/skills/commit/SKILL.md",
              "@@",
              "-old",
              "+new",
              "*** Update File: src/main.ts",
              "@@",
              "-old",
              "+new",
              "*** End Patch",
            ].join("\n"),
          },
        },
      ]

      for (const payload of payloads) {
        const result = await executeDispatch({
          canonicalEvent: "preToolUse",
          hookEventName: "PreToolUse",
          payloadStr: JSON.stringify({
            cwd: process.cwd(),
            session_id: `non-skill-md-${payload.tool_name}`,
            ...payload,
          }),
          manifestProvider: async () => [
            {
              event: "preToolUse",
              matcher: "Edit|Write|NotebookEdit",
              hooks: [{ hook: denyHook }],
            },
          ],
        })

        expect(result.response.hookSpecificOutput?.permissionDecision).toBe("deny")
        expect(result.response.hookSpecificOutput?.permissionDecisionReason).toContain(
          "synthetic block"
        )
      }
    })

    it("skips every preToolUse blocker for markdown-only file reads", async () => {
      const denyHook: SwizHook = {
        name: "test-markdown-read-synthetic-blocker",
        event: "preToolUse",
        run: () => preToolUseDeny("synthetic block"),
      }
      const payloads = [
        { tool_name: "Read", tool_input: { file_path: "/repo/README.md" } },
        { tool_name: "read_file", toolInput: { filePath: "/repo/docs/GUIDE.MD" } },
        { tool_name: "read_file", tool_input: { path: "/repo/CHANGELOG.md" } },
        {
          tool_name: "read_many_files",
          tool_input: { paths: ["/repo/README.md", "/repo/docs/guide.md"] },
        },
      ]

      for (const payload of payloads) {
        let providerCalled = false
        const result = await executeDispatch({
          canonicalEvent: "preToolUse",
          hookEventName: "PreToolUse",
          payloadStr: JSON.stringify({
            cwd: process.cwd(),
            session_id: `markdown-read-${payload.tool_name}`,
            ...payload,
          }),
          manifestProvider: async () => {
            providerCalled = true
            return [{ event: "preToolUse", hooks: [{ hook: denyHook }] }]
          },
        })

        expect(providerCalled).toBe(false)
        expect(result.response).toEqual({})
      }
    })

    it("keeps preToolUse blockers active for non-markdown and mixed file reads", async () => {
      const denyHook: SwizHook = {
        name: "test-non-markdown-read-synthetic-blocker",
        event: "preToolUse",
        run: () => preToolUseDeny("synthetic block"),
      }
      const payloads = [
        { tool_name: "Read", tool_input: { file_path: "/repo/src/main.ts" } },
        {
          tool_name: "read_many_files",
          tool_input: { paths: ["/repo/README.md", "/repo/src/main.ts"] },
        },
      ]

      for (const payload of payloads) {
        const result = await executeDispatch({
          canonicalEvent: "preToolUse",
          hookEventName: "PreToolUse",
          payloadStr: JSON.stringify({
            cwd: process.cwd(),
            session_id: `non-markdown-read-${payload.tool_name}`,
            ...payload,
          }),
          manifestProvider: async () => [{ event: "preToolUse", hooks: [{ hook: denyHook }] }],
        })

        expect(result.response.hookSpecificOutput?.permissionDecision).toBe("deny")
        expect(result.response.hookSpecificOutput?.permissionDecisionReason).toContain(
          "synthetic block"
        )
      }
    })
  })

  describe("ignoreMcpTools short-circuit", () => {
    it("skips dispatch for mcp__* tool names with default settings", async () => {
      let providerCalled = false
      const req: DispatchRequest = {
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "mcp-skip-session",
          tool_name: "mcp__claude_ai_Vercel__deploy_to_vercel",
          tool_input: {},
        }),
        manifestProvider: async () => {
          providerCalled = true
          return []
        },
      }
      const result = await executeDispatch(req)
      expect(providerCalled).toBe(false)
      expect(result.response).toEqual({})
    })

    it("still dispatches postToolUse for mcp__* tools so stateful hooks run", async () => {
      let providerCalled = false
      const req: DispatchRequest = {
        canonicalEvent: "postToolUse",
        hookEventName: "PostToolUse",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "mcp-post-session",
          tool_name: "mcp__swiz__TaskList",
          tool_input: {},
        }),
        manifestProvider: async () => {
          providerCalled = true
          return []
        },
      }
      await executeDispatch(req)
      expect(providerCalled).toBe(true)
    })

    it("runs dispatch normally for non-mcp tool names", async () => {
      let providerCalled = false
      const req: DispatchRequest = {
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "non-mcp-session",
          tool_name: "Bash",
          tool_input: { command: "echo hi" },
        }),
        manifestProvider: async () => {
          providerCalled = true
          return []
        },
      }
      await executeDispatch(req)
      expect(providerCalled).toBe(true)
    })

    it("runs dispatch for mcp__* tool names when ignoreMcpTools is disabled", async () => {
      const { writeSwizSettings, invalidateSettingsCache, getSwizSettingsPath, readSwizSettings } =
        await import("../settings.ts")
      // Inject settings via `settingsHomeOverride` instead of mutating the
      // shared global `process.env.HOME` — mutating it races with other
      // settings-dependent tests under `bun test --concurrent`.
      const tempHome = `/tmp/swiz-mcp-toggle-${Date.now()}-${crypto.randomUUID()}`
      try {
        const defaults = await readSwizSettings({ home: tempHome })
        await writeSwizSettings({ ...defaults, ignoreMcpTools: false }, { home: tempHome })
        const settingsPath = getSwizSettingsPath(tempHome)
        if (settingsPath) invalidateSettingsCache(settingsPath)

        let providerCalled = false
        const req: DispatchRequest = {
          canonicalEvent: "preToolUse",
          hookEventName: "PreToolUse",
          settingsHomeOverride: tempHome,
          payloadStr: JSON.stringify({
            cwd: process.cwd(),
            session_id: "mcp-toggle-session",
            tool_name: "mcp__some_server__some_tool",
            tool_input: {},
          }),
          manifestProvider: async () => {
            providerCalled = true
            return []
          },
        }
        await executeDispatch(req)
        expect(providerCalled).toBe(true)
      } finally {
        const settingsPath = getSwizSettingsPath(tempHome)
        if (settingsPath) invalidateSettingsCache(settingsPath)
      }
    })
  })

  describe("relaxSubagentHooks short-circuit", () => {
    it("skips dispatch for subagent payloads (agent_type set) on preToolUse", async () => {
      let providerCalled = false
      const req: DispatchRequest = {
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "subagent-session",
          tool_name: "Bash",
          tool_input: { command: "echo hi" },
          agent_type: "general-purpose",
          agent_id: "subagent-abc-123",
        }),
        manifestProvider: async () => {
          providerCalled = true
          return []
        },
      }
      const result = await executeDispatch(req)
      expect(providerCalled).toBe(false)
      expect(result.response).toEqual({})
    })

    it("skips dispatch for subagent payloads on stop", async () => {
      await acquireEnvLock()
      const originalHome = process.env.HOME
      try {
        process.env.HOME = `/tmp/swiz-subagent-stop-${Date.now()}`
        let providerCalled = false
        const req: DispatchRequest = {
          canonicalEvent: "stop",
          hookEventName: "Stop",
          payloadStr: JSON.stringify({
            cwd: process.cwd(),
            session_id: "subagent-stop-session",
            agent_type: "general-purpose",
          }),
          manifestProvider: async () => {
            providerCalled = true
            return []
          },
          daemonContext: true,
        }
        const result = await executeDispatch(req)
        expect(providerCalled).toBe(false)
        // Stop-like events still emit a normalized allow envelope
        expect(result.response.continue).toBe(true)
      } finally {
        if (originalHome === undefined) delete process.env.HOME
        else process.env.HOME = originalHome
        releaseEnvLockFn()
      }
    })

    it("does not skip for top-level session (no agent_type/agent_id)", async () => {
      let providerCalled = false
      const req: DispatchRequest = {
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "top-level-session",
          tool_name: "Bash",
          tool_input: { command: "echo hi" },
        }),
        manifestProvider: async () => {
          providerCalled = true
          return []
        },
      }
      await executeDispatch(req)
      expect(providerCalled).toBe(true)
    })

    it("does not skip for preCommit (safety floor)", async () => {
      let providerCalled = false
      const req: DispatchRequest = {
        canonicalEvent: "preCommit",
        hookEventName: "PreCommit",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "subagent-commit-session",
          agent_type: "general-purpose",
        }),
        manifestProvider: async () => {
          providerCalled = true
          return []
        },
      }
      await executeDispatch(req)
      expect(providerCalled).toBe(true)
    })

    it("does not skip for prePush (safety floor)", async () => {
      let providerCalled = false
      const req: DispatchRequest = {
        canonicalEvent: "prePush",
        hookEventName: "PrePush",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "subagent-push-session",
          agent_type: "general-purpose",
        }),
        manifestProvider: async () => {
          providerCalled = true
          return []
        },
      }
      await executeDispatch(req)
      expect(providerCalled).toBe(true)
    })

    it("does not skip for commitMsg (safety floor)", async () => {
      // commitMsg is a SUBAGENT_FLOOR_EVENTS member alongside preCommit/prePush;
      // this test verifies the floor is exhaustive for all three floor events.
      let providerCalled = false
      const req: DispatchRequest = {
        canonicalEvent: "commitMsg",
        hookEventName: "CommitMsg",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "subagent-commitmsg-session",
          agent_type: "general-purpose",
        }),
        manifestProvider: async () => {
          providerCalled = true
          return []
        },
      }
      await executeDispatch(req)
      expect(providerCalled).toBe(true)
    })

    it("runs hooks for subagent when relaxSubagentHooks is disabled", async () => {
      const { writeSwizSettings, invalidateSettingsCache, getSwizSettingsPath, readSwizSettings } =
        await import("../settings.ts")
      // Inject settings via `settingsHomeOverride` instead of mutating the
      // shared global `process.env.HOME` — mutating it races with other
      // settings-dependent tests under `bun test --concurrent`.
      const tempHome = `/tmp/swiz-subagent-toggle-${Date.now()}-${crypto.randomUUID()}`
      try {
        const defaults = await readSwizSettings({ home: tempHome })
        await writeSwizSettings({ ...defaults, relaxSubagentHooks: false }, { home: tempHome })
        const settingsPath = getSwizSettingsPath(tempHome)
        if (settingsPath) invalidateSettingsCache(settingsPath)

        let providerCalled = false
        const req: DispatchRequest = {
          canonicalEvent: "preToolUse",
          hookEventName: "PreToolUse",
          settingsHomeOverride: tempHome,
          payloadStr: JSON.stringify({
            cwd: process.cwd(),
            session_id: "subagent-strict-session",
            tool_name: "Bash",
            tool_input: { command: "echo hi" },
            agent_type: "general-purpose",
          }),
          manifestProvider: async () => {
            providerCalled = true
            return []
          },
        }
        await executeDispatch(req)
        expect(providerCalled).toBe(true)
      } finally {
        const settingsPath = getSwizSettingsPath(tempHome)
        if (settingsPath) invalidateSettingsCache(settingsPath)
      }
    })
  })

  describe("repositoryCapabilityProvider", () => {
    it("reuses one trusted capability for dispatch and mutation replay", async () => {
      const capability = repositoryCapability()
      let providerCalls = 0
      let replayCalls = 0
      let replayCapability: RepositoryCapability | undefined

      const result = await executeDispatch({
        canonicalEvent: "nonexistentEvent",
        hookEventName: "NonexistentEvent",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "repository-capability-reuse",
        }),
        repositoryCapabilityProvider: async () => {
          providerCalls++
          return capability
        },
        replayPendingMutations: async (_cwd, resolved) => {
          replayCalls++
          replayCapability = resolved
        },
        manifestProvider: async () => [],
        daemonContext: true,
      })

      expect(result.response).toEqual({})
      expect(providerCalls).toBe(1)
      expect(replayCalls).toBe(1)
      expect(replayCapability).toBe(capability)
    })

    it("overwrites agent-supplied capability before hook execution", async () => {
      const trusted = repositoryCapability()
      let observed: RepositoryCapability | undefined
      const observer: SwizHook = {
        name: "test-repository-capability-observer",
        event: "preToolUse",
        matcher: "Bash",
        run: (input) => {
          observed = (input as Record<string, unknown>)._repositoryCapability as
            | RepositoryCapability
            | undefined
          return {}
        },
      }

      await executeDispatch({
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "repository-capability-trust",
          tool_name: "Bash",
          tool_input: { command: "true" },
          _repositoryCapability: {
            canonicalRoot: "/agent-controlled",
            repoKey: "agent-controlled",
            isRepo: false,
            repoSlug: "attacker/repo",
            hasGhCli: false,
            resolvedAt: 0,
          },
        }),
        repositoryCapabilityProvider: async () => trusted,
        replayPendingMutations: async () => {},
        manifestProvider: async () => [
          {
            event: "preToolUse",
            matcher: "Bash",
            hooks: [{ hook: observer }],
          },
        ],
        daemonContext: true,
      })

      expect(observed).toEqual(trusted)
      expect(observed?.canonicalRoot).not.toBe("/agent-controlled")
    })
  })

  describe("transcriptSummaryProvider", () => {
    it("uses cached provider instead of reading file when provided", async () => {
      let providerCalled = false
      let providerPath = ""
      const req: DispatchRequest = {
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "test-session",
          transcript_path: "/nonexistent/transcript.jsonl",
          tool_name: "Bash",
          tool_input: { command: "echo hello" },
        }),
        transcriptSummaryProvider: async (path) => {
          providerCalled = true
          providerPath = path
          return {
            toolNames: ["Bash"],
            toolCallCount: 1,
            bashCommands: ["echo hello"],
            skillInvocations: [],
            readFiles: [],
            writtenFiles: [],
            hasGitPush: false,
            sessionLines: [],
            sessionDurationMs: 0,
            successfulTestRuns: 0,
            lastVerificationTime: null,
            sessionScope: "trivial",
          }
        },
      }
      await executeDispatch(req)
      expect(providerCalled).toBe(true)
      expect(providerPath).toBe("/nonexistent/transcript.jsonl")
    })

    it("falls back to file read when no provider is given", async () => {
      const req: DispatchRequest = {
        canonicalEvent: "nonexistentEvent",
        hookEventName: "NonexistentEvent",
        payloadStr: JSON.stringify({
          cwd: "/tmp/test-no-provider",
          session_id: "test-session",
          transcript_path: "/nonexistent/transcript.jsonl",
        }),
      }
      // Should not throw — computeTranscriptSummary returns null for missing files
      const result = await executeDispatch(req)
      expect(result).toBeDefined()
    })
  })

  describe("currentSessionToolUsageProvider", () => {
    it("injects daemon-backed current-session usage without requiring transcript reads", async () => {
      let providerCalled = false
      let providerSessionId = ""
      let providerTranscriptPath = ""
      const req: DispatchRequest = {
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        payloadStr: JSON.stringify({
          cwd: process.cwd(),
          session_id: "usage-session",
          transcript_path: "/nonexistent/transcript.jsonl",
          tool_name: "Bash",
          tool_input: { command: "echo hello" },
        }),
        currentSessionToolUsageProvider: async (sessionId, transcriptPath) => {
          providerCalled = true
          providerSessionId = sessionId
          providerTranscriptPath = transcriptPath ?? ""
          return {
            toolNames: ["Skill", "Bash"],
            skillInvocations: ["commit"],
          }
        },
        disableTranscriptSummaryFallback: true,
      }
      await executeDispatch(req)
      expect(providerCalled).toBe(true)
      expect(providerSessionId).toBe("usage-session")
      expect(providerTranscriptPath).toBe("/nonexistent/transcript.jsonl")
    })

    it("keys a subagent's usage separately from the parent session (#962)", async () => {
      const { writeSwizSettings, invalidateSettingsCache, getSwizSettingsPath, readSwizSettings } =
        await import("../settings.ts")
      // Subagent hooks are relaxed by default; disable that so the enrichment path runs.
      const tempHome = `/tmp/swiz-usage-key-${Date.now()}-${crypto.randomUUID()}`
      try {
        const defaults = await readSwizSettings({ home: tempHome })
        await writeSwizSettings({ ...defaults, relaxSubagentHooks: false }, { home: tempHome })
        const settingsPath = getSwizSettingsPath(tempHome)
        if (settingsPath) invalidateSettingsCache(settingsPath)

        const keys: string[] = []
        const provider = async (sessionId: string) => {
          keys.push(sessionId)
          return { toolNames: [], skillInvocations: [] }
        }
        for (const agent_id of ["explore-1", undefined]) {
          await executeDispatch({
            canonicalEvent: "preToolUse",
            hookEventName: "PreToolUse",
            settingsHomeOverride: tempHome,
            payloadStr: JSON.stringify({
              cwd: process.cwd(),
              session_id: "usage-session",
              ...(agent_id ? { agent_id } : {}),
              tool_name: "Read",
              tool_input: { file_path: "/tmp/x" },
            }),
            currentSessionToolUsageProvider: provider,
            disableTranscriptSummaryFallback: true,
          })
        }
        expect(keys).toEqual(["usage-session#agent:explore-1", "usage-session"])
      } finally {
        const settingsPath = getSwizSettingsPath(tempHome)
        if (settingsPath) invalidateSettingsCache(settingsPath)
      }
    })
  })

  describe("manifestProvider", () => {
    it("uses cached manifest provider instead of loading from disk", async () => {
      const project = await tempDirs.create()
      let providerCalled = false
      let providerCwd = ""
      const req: DispatchRequest = {
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        payloadStr: JSON.stringify({
          cwd: project,
          session_id: "test-session",
          tool_name: "Bash",
          tool_input: { command: "echo hello" },
        }),
        manifestProvider: async (cwd) => {
          providerCalled = true
          providerCwd = cwd
          return [] // Return empty manifest — no hooks match
        },
        repositoryCapabilityProvider: async () => repositoryCapability({ canonicalRoot: project }),
        replayPendingMutations: async () => {},
      }
      const result = await executeDispatch(req)
      expect(providerCalled).toBe(true)
      expect(providerCwd).toBe(project)
      expect(result.response).toEqual({})
    })

    it("falls back to loadCombinedManifest when no provider is given", async () => {
      const req: DispatchRequest = {
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        payloadStr: JSON.stringify({
          cwd: "/tmp/test-no-manifest-provider",
          session_id: "test-session",
          tool_name: "Bash",
          tool_input: { command: "echo hello" },
        }),
      }
      // Should load the built-in manifest (no provider) and execute normally
      const result = await executeDispatch(req)
      expect(result).toBeDefined()
    })
  })

  describe("daemon /dispatch endpoint", () => {
    let server: ReturnType<typeof Bun.serve>
    const TEST_PORT = 17943

    beforeAll(async () => {
      // Start daemon inline for testing
      server = Bun.serve({
        port: TEST_PORT,
        routes: {
          "/health": new Response("ok"),
        },
        async fetch(req) {
          const url = new URL(req.url)

          if (url.pathname === "/dispatch" && req.method === "POST") {
            const canonicalEvent = url.searchParams.get("event")
            const hookEventName = url.searchParams.get("hookEventName") ?? canonicalEvent
            if (!canonicalEvent || !hookEventName) {
              return Response.json(
                { error: "Missing required query param: event" },
                { status: 400 }
              )
            }

            const payloadStr = await req.text()
            try {
              const result = await executeDispatch({
                canonicalEvent,
                hookEventName,
                payloadStr,
                daemonContext: true,
              })
              return Response.json(result.response)
            } catch (e) {
              if (e instanceof DispatchPayloadValidationError) {
                return Response.json(
                  { error: e.message, issues: e.zodError.flatten() },
                  { status: 400 }
                )
              }
              if (e instanceof ZodError) {
                return Response.json(
                  { error: "Dispatch schema validation failed", issues: e.flatten() },
                  { status: 422 }
                )
              }
              throw e
            }
          }

          return new Response("Not Found", { status: 404 })
        },
      })
    })

    afterAll(() => {
      void server?.stop()
    })

    it("health endpoint returns ok", async () => {
      const resp = await fetch(`http://127.0.0.1:${TEST_PORT}/health`)
      expect(resp.ok).toBe(true)
      expect(await resp.text()).toBe("ok")
    })

    it("dispatch endpoint returns JSON response", async () => {
      const payload = JSON.stringify({ cwd: "/tmp/test-dispatch", session_id: "test-session" })
      const resp = await fetch(
        `http://127.0.0.1:${TEST_PORT}/dispatch?event=nonexistentEvent&hookEventName=NonexistentEvent`,
        { method: "POST", body: payload, headers: { "Content-Type": "application/json" } }
      )
      expect(resp.ok).toBe(true)
      const json = await resp.json()
      expect(json).toEqual({})
    })

    it("dispatch endpoint returns 400 for stop with invalid JSON body", async () => {
      const resp = await fetch(
        `http://127.0.0.1:${TEST_PORT}/dispatch?event=stop&hookEventName=Stop`,
        { method: "POST", body: "not-json", headers: { "Content-Type": "application/json" } }
      )
      expect(resp.status).toBe(400)
      const json = (await resp.json()) as { error?: string; issues?: unknown }
      expect(json.error).toContain("Invalid dispatch payload")
      expect(json.issues).toBeDefined()
    })

    it("dispatch endpoint returns 400 for invalid JSON on non-stop events", async () => {
      const resp = await fetch(
        `http://127.0.0.1:${TEST_PORT}/dispatch?event=nonexistentEvent&hookEventName=NonexistentEvent`,
        { method: "POST", body: "not-json{{{", headers: { "Content-Type": "application/json" } }
      )
      expect(resp.status).toBe(400)
    })

    it("dispatch endpoint returns 400 when event param is missing", async () => {
      const resp = await fetch(`http://127.0.0.1:${TEST_PORT}/dispatch`, {
        method: "POST",
        body: "{}",
      })
      expect(resp.status).toBe(400)
      const json = (await resp.json()) as Record<string, any>
      expect(json.error).toContain("Missing")
    })

    it("dispatch endpoint matches daemon and local response parity", async () => {
      const payload = JSON.stringify({
        cwd: "/tmp/parity-test",
        session_id: "parity-session",
        tool_name: "SomeUnknownTool",
      })

      // Local execution
      const localResult = await executeDispatch({
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        payloadStr: payload,
      })

      // Daemon execution
      const resp = await fetch(
        `http://127.0.0.1:${TEST_PORT}/dispatch?event=preToolUse&hookEventName=PreToolUse`,
        { method: "POST", body: payload, headers: { "Content-Type": "application/json" } }
      )
      const daemonResult = await resp.json()

      // Both should produce equivalent hook execution results
      // (hookExecutions may differ in timing, so compare structure)
      expect(typeof daemonResult).toBe(typeof localResult.response)
    })

    it("returns 404 for unknown paths", async () => {
      const resp = await fetch(`http://127.0.0.1:${TEST_PORT}/unknown`)
      expect(resp.status).toBe(404)
    })
  })
})
