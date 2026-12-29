import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { daemonDispatchPolicy, resetDaemonBackoff, tryDaemonDispatch } from "./daemon-client.ts"
import {
  assertNormalizedDispatchPayload,
  coerceDispatchAgentEnvelopeInPlace,
  parseValidatedAgentDispatchWireJson,
} from "./dispatch-zod-surfaces.ts"
import { formatRecoveryOutput } from "./recovery-output.ts"

const canonical = "preSkillShellCommand"
const native = "PreSkillShellCommand"

const originalNoDaemon = process.env.SWIZ_NO_DAEMON
beforeEach(() => {
  delete process.env.SWIZ_NO_DAEMON
  resetDaemonBackoff()
})
afterEach(() => {
  if (originalNoDaemon === undefined) delete process.env.SWIZ_NO_DAEMON
  else process.env.SWIZ_NO_DAEMON = originalNoDaemon
  resetDaemonBackoff()
})

function expectDenied(output: Record<string, any>): void {
  expect(output.hookSpecificOutput).toMatchObject({
    hookEventName: native,
    permissionDecision: "deny",
  })
  expect(output.error).toBeUndefined()
  expect(output.hookSpecificOutput.updatedInput).toBeUndefined()
}

describe("PreSkill dispatch boundaries", () => {
  test("validates the injected command before dispatch", () => {
    expect(() => assertNormalizedDispatchPayload(canonical, { tool_input: {} })).toThrow(
      "Invalid dispatch payload"
    )
  })

  test.each([
    { error: "dispatch timeout" },
    { hookSpecificOutput: { permissionDecision: "ask" } },
    { hookSpecificOutput: { permissionDecision: "allow", updatedInput: { command: "changed" } } },
  ])("emits a native denial for %j", (output) => {
    expectDenied(parseValidatedAgentDispatchWireJson(output, canonical, native, "claude"))
  })

  test("marks a checked pass without granting permission", () => {
    expect(parseValidatedAgentDispatchWireJson({}, canonical, native, "claude")).toEqual({
      hookSpecificOutput: { hookEventName: native },
    })
  })

  test("coercion preserves diagnostics and remains idempotent", () => {
    const output: Record<string, any> = {
      hookExecutions: [{ file: "fixture", status: "error" }],
      error: "check failed",
    }
    coerceDispatchAgentEnvelopeInPlace(output, canonical, native, "claude")
    expectDenied(output)
    expect(output.hookExecutions).toHaveLength(1)
    const once = structuredClone(output)
    coerceDispatchAgentEnvelopeInPlace(output, canonical, native, "claude")
    expect(output).toEqual(once)
  })

  test.each([
    {},
    { systemMessage: "check exploded" },
    { hookSpecificOutput: { additionalContext: "check exploded" } },
  ])("blocks recovery instead of returning an unchecked pass: %j", async (output) => {
    const response = await formatRecoveryOutput(output, canonical, native, undefined, "claude")
    expectDenied(response)
    if (Object.keys(output).length) expect(JSON.stringify(response)).toContain("check exploded")
  })

  test("uses blocking recovery for daemon timeouts", () => {
    expect(daemonDispatchPolicy(canonical).timeoutFallback).toBe("block")
  })

  test.each([{}, { systemMessage: "unknown event" }])(
    "rejects an unchecked old-daemon answer %j",
    async (response) => {
      let requests = 0
      const result = await tryDaemonDispatch(canonical, native, "{}", {
        circuitPath: null,
        fetch: async () => {
          requests++
          return Response.json(response)
        },
      })
      expect(requests).toBe(1)
      expect(result.kind).toBe("unavailable")
    }
  )

  test.each([
    { hookSpecificOutput: { hookEventName: native } },
    {
      hookSpecificOutput: {
        hookEventName: native,
        permissionDecision: "deny",
        permissionDecisionReason: "Blocked.",
      },
    },
    { continue: false, stopReason: "Stop the skill." },
  ])("accepts a checked native daemon response %j", async (response) => {
    let requests = 0
    const result = await tryDaemonDispatch(canonical, native, "{}", {
      circuitPath: null,
      fetch: async () => {
        requests++
        return Response.json(response)
      },
    })
    expect(requests).toBe(1)
    expect(result).toEqual({ kind: "response", response })
  })
})
