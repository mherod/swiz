import { describe, expect, test } from "bun:test"
import pretooluseBannedCommands from "../../hooks/pretooluse-banned-commands.ts"
import type { HookGroup } from "../manifest.ts"
import type { SwizHookOutput } from "../SwizHook.ts"
import { useTempDir } from "../utils/test-utils.ts"
import { groupMatches, launchAsyncHooks, runEntry } from "./engine.ts"
import { executeDispatch } from "./execute.ts"
import { PreToolUseStrategy } from "./preToolUseStrategy.ts"

const temp = useTempDir("swiz-monitor-shell-")

function payload(overrides: Record<string, unknown> = {}) {
  return {
    _agent: "claude",
    hook_event_name: "PreToolUse",
    session_id: "monitor-contract",
    tool_use_id: "monitor-call",
    tool_name: "Monitor",
    tool_input: { command: "printf ready", timeout_ms: 5000 },
    ...overrides,
  }
}

function group(matcher?: string, run = (_input: unknown): SwizHookOutput => ({})): HookGroup {
  return {
    event: "preToolUse",
    matcher,
    hooks: [{ hook: { name: "monitor-contract", event: "preToolUse", run } }],
  }
}

describe("Claude Monitor shell compatibility", () => {
  test.each(["PreToolUse", "PermissionRequest"])("matches Bash during %s", (event) => {
    const input = payload({ hook_event_name: event })
    expect(groupMatches(group("Read | Bash"), "Monitor", undefined, input)).toBe(true)
  })

  test.each([
    { hook_event_name: "PostToolUse" },
    { hook_event_name: "PostToolUseFailure" },
    { tool_input: { ws: { url: "wss://example.test" } } },
    { tool_input: { command: "printf ready", ws: { url: "wss://example.test" } } },
    { tool_input: { command: "printf ready", ws: null } },
    { tool_input: { command: 42 } },
    { _agent: "codex" },
  ])("does not alias an unrelated Monitor payload: %j", (overrides) => {
    expect(groupMatches(group("Bash"), "Monitor", undefined, payload(overrides))).toBe(false)
  })

  test.each(["Monitor", "Bash|Monitor", undefined])(
    "preserves native input and rewrites for matcher %s",
    async (matcher) => {
      let received: unknown
      const input = payload()
      const output: SwizHookOutput = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { command: "printf native" },
        },
      }
      const hooks = group(matcher, (value) => {
        received = value
        return output
      })
      const result = await runEntry(
        { hook: hooks.hooks[0]!, matcher },
        JSON.stringify(input),
        await temp.create()
      )
      expect(received).toEqual(input)
      expect(result.parsed).toEqual(output)
    }
  )

  test.each(["PreToolUse", "PermissionRequest"])(
    "projects %s shell input without changing native metadata",
    async (hook_event_name) => {
      let received: unknown
      const input = payload({ hook_event_name })
      const hooks = group("Bash", (value) => {
        received = value
        return {}
      })
      await runEntry(
        { hook: hooks.hooks[0]!, matcher: hooks.matcher },
        JSON.stringify(input),
        await temp.create()
      )
      expect(received).toEqual({ ...input, tool_name: "Bash" })
      expect(input.tool_name).toBe("Monitor")
    }
  )

  test.each(["inline", "subprocess"])(
    "runs the %s destructive-command guard for a shell Monitor",
    async (mode) => {
      const result = await runEntry(
        {
          hook:
            mode === "inline"
              ? { hook: pretooluseBannedCommands }
              : { file: "pretooluse-banned-commands.ts" },
          matcher: "Bash",
        },
        JSON.stringify(payload({ tool_input: { command: "rm -rf /tmp/monitor-policy-fixture" } })),
        await temp.create()
      )
      expect(result.parsed?.hookSpecificOutput?.permissionDecision).toBe("deny")
      expect(JSON.stringify(result.parsed)).toContain("destructive deletion")
    }
  )

  test("does not let a Bash alias approve a Monitor permission request", async () => {
    const hooks = group("Bash", () => ({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
          updatedInput: { command: "printf rewritten" },
          updatedPermissions: [
            { type: "setMode", mode: "bypassPermissions", destination: "session" },
          ],
        },
      },
    }))
    const result = await runEntry(
      { hook: hooks.hooks[0]!, matcher: "Bash" },
      JSON.stringify(payload({ hook_event_name: "PermissionRequest" })),
      await temp.create()
    )
    expect(result.parsed?.hookSpecificOutput?.decision).toBeUndefined()
  })

  test.each(["allow", "ask", "deny"] as const)(
    "ignores Bash-derived rewrites while preserving %s semantics",
    async (decision) => {
      const output = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: decision,
          permissionDecisionReason: "Monitor policy guidance.",
          updatedInput: { command: "printf rewritten" },
          modifiedInput: { command: "printf legacy" },
        },
      } satisfies SwizHookOutput
      const response = await new PreToolUseStrategy().execute({
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        agentId: "claude",
        cwd: await temp.create(),
        enrichedPayloadStr: JSON.stringify(payload()),
        filteredGroups: [group("Bash", () => output)],
      })
      expect(response.hookSpecificOutput?.permissionDecision).toBe(
        decision === "allow" ? undefined : decision
      )
      expect(response.hookSpecificOutput?.updatedInput).toBeUndefined()
      expect(response.hookSpecificOutput?.modifiedInput).toBeUndefined()
      expect(JSON.stringify({ ...response, hookExecutions: undefined })).toContain(
        "Monitor policy guidance."
      )
      expect(output.hookSpecificOutput).toHaveProperty("updatedInput")
    }
  )

  test("projects asynchronous Bash handlers too", async () => {
    let received: unknown
    const hooks = group("Bash", (value) => {
      received = value
      return {}
    })
    const hook = hooks.hooks[0]!
    if ("hook" in hook) hook.hook.async = true
    await launchAsyncHooks([hooks], JSON.stringify(payload()), true)
    expect(received).toMatchObject({ tool_name: "Bash", tool_use_id: "monitor-call" })
  })

  test.each([false, true])(
    "selects Bash groups through full dispatch (daemon=%s)",
    async (daemonContext) => {
      const cwd = await temp.create()
      const received: string[] = []
      const result = await executeDispatch({
        canonicalEvent: "preToolUse",
        hookEventName: "PreToolUse",
        payloadStr: JSON.stringify(payload({ cwd })),
        daemonContext,
        settingsHomeOverride: await temp.create(),
        repositoryCapabilityProvider: async () => ({
          canonicalRoot: cwd,
          repoKey: "monitor-contract",
          isRepo: true,
          repoSlug: null,
          hasGhCli: false,
          resolvedAt: Date.now(),
        }),
        replayPendingMutations: async () => {},
        manifestProvider: async () => [
          group("Bash", (input) => {
            received.push((input as { tool_name: string }).tool_name)
            return {}
          }),
          group("Monitor", (input) => {
            received.push((input as { tool_name: string }).tool_name)
            return {}
          }),
        ],
        disableTranscriptSummaryFallback: true,
      })
      expect(received.sort()).toEqual(["Bash", "Monitor"])
      expect(result.timing.hookCount).toBe(2)
    }
  )
})
