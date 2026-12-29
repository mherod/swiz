import { describe, expect, test } from "bun:test"
import { stopHookOutputSchema } from "../schemas.ts"
import { parseValidatedAgentDispatchWireJson } from "./dispatch-zod-surfaces.ts"
import {
  DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT,
  normalizeStopDispatchResponseInPlace,
} from "./stop-response.ts"

describe("Stop output line limit", () => {
  const lines = Array.from({ length: 25 }, (_, index) => `line ${index + 1}`)

  test.each(["stop", "subagentStop"])("caps %s without changing the original report", (event) => {
    const reason = lines.join("\r\n")
    const input = { decision: "block", reason, stopReason: reason, systemMessage: reason }
    const wire = parseValidatedAgentDispatchWireJson(input, event, event, "codex")
    expect(wire.decision).toBe("block")
    expect(wire.reason.split("\n")).toEqual([
      ...lines.slice(0, 18),
      "… 6 lines omitted …",
      "line 25",
    ])
    expect(wire.stopReason).toBeUndefined()
    expect(wire.systemMessage).toBeUndefined()
    expect(input.reason).toBe(reason)
  })

  test("Codex keeps wide lines short and preserves the next action", () => {
    const reason = `Build failed in app.ts. ${"details ".repeat(500)}\nRun bun run build.`
    const wire = parseValidatedAgentDispatchWireJson(
      { decision: "block", reason, systemMessage: reason, stopReason: reason },
      "stop",
      "Stop",
      "codex"
    )
    expect(wire.reason).toStartWith("Build failed in app.ts.")
    expect(wire.reason).toEndWith("Run bun run build.")
    expect(wire.reason.length).toBeLessThanOrEqual(300)
    expect(Object.keys(wire).sort()).toEqual(["decision", "reason"])
  })

  test("Codex keeps advisories separate from a forced stop", () => {
    const warning = "Review task 2."
    const input = { reason: warning, stopReason: warning, systemMessage: warning }
    const wire = (value: boolean) =>
      parseValidatedAgentDispatchWireJson({ ...input, continue: value }, "stop", "Stop", "codex")
    expect(wire(true)).toEqual({ continue: true, systemMessage: warning })
    expect(wire(false)).toEqual({ continue: false, stopReason: warning })
  })

  test("a clean Codex Stop does not create a new UI warning", () => {
    const input = {}
    normalizeStopDispatchResponseInPlace(input, "Stop")
    expect(parseValidatedAgentDispatchWireJson(input, "stop", "Stop", "codex")).toEqual({
      continue: true,
      reason: DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT,
    })
  })

  test("Stop dispatch errors respect the same limit", () => {
    const input = { error: lines.join("\n") }
    const wire = (agent: string) =>
      parseValidatedAgentDispatchWireJson(input, "stop", "Stop", agent)
    expect(wire("codex").systemMessage.split("\n")).toHaveLength(20)
    expect(wire("claude").error.split("\n")).toHaveLength(20)
    expect(input.error).toBe(lines.join("\n"))
  })

  test("counts blank lines and preserves an exact 20-line advisory", () => {
    const reason = lines.slice(0, 20).join("\r\n")
    const input = { continue: true, reason, systemMessage: `${reason}\n` }
    const wire = parseValidatedAgentDispatchWireJson(input, "stop", "Stop", "claude")
    expect(wire.reason).toBe(reason)
    expect(wire.systemMessage.split("\n")).toHaveLength(20)
    expect(wire.decision).toBeUndefined()
  })

  test.each([
    ["cursor", "stop", "followup_message"],
    ["gemini", "AfterAgent", "reason"],
    ["antigravity", "Stop", "reason"],
  ] as const)("limits %s feedback after joining fields", (agent, event, field) => {
    const reason = lines.slice(0, 15).join("\n")
    const systemMessage = lines.slice(15).join("\n")
    const input = { decision: "block", reason, systemMessage }
    const wire = parseValidatedAgentDispatchWireJson(input, "stop", event, agent)
    expect(wire[field].split("\n")).toHaveLength(20)
    expect(wire[field]).toContain("lines omitted")
  })

  test("leaves other events alone", () => {
    const reason = lines.join("\n")
    const input = { decision: "block", reason }
    const wire = parseValidatedAgentDispatchWireJson(input, "postToolUse", "PostToolUse", "claude")
    expect(wire.reason).toBe(reason)
  })
})

describe("normalizeStopDispatchResponseInPlace", () => {
  test("coerces empty object to a stopHookOutputSchema-valid envelope", () => {
    const r: Record<string, any> = {}
    normalizeStopDispatchResponseInPlace(r, "Stop")
    expect(r.continue).toBe(true)
    expect(stopHookOutputSchema.safeParse(r).success).toBe(true)
    expect(r.hookSpecificOutput).toBeUndefined()
    expect(r.reason).toBe(DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT)
    expect(r.stopReason).toBe(DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT)
  })

  test("replaces continue: false with true when context is present", () => {
    const r: Record<string, any> = {
      continue: false,
      systemMessage: "ok",
      reason: "r",
    }
    normalizeStopDispatchResponseInPlace(r, "Stop")
    expect(r.continue).toBe(true)
    expect(r.stopReason).toBe("r")
    expect(stopHookOutputSchema.safeParse(r).success).toBe(true)
  })

  test("preserves stop hook block with stopReason — does not inject generic allow context", () => {
    const r: Record<string, any> = {
      continue: false,
      stopReason: "Uncommitted changes must be resolved before stopping.",
    }
    normalizeStopDispatchResponseInPlace(r, "Stop")
    expect(r.continue).toBe(true)
    expect(r.reason).toBe("Uncommitted changes must be resolved before stopping.")
    expect(r.hookSpecificOutput).toBeUndefined()
    expect(stopHookOutputSchema.safeParse(r).success).toBe(true)
    const hso = r.hookSpecificOutput as { additionalContext?: string } | undefined
    expect(hso?.additionalContext).not.toBe(DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT)
  })

  test.each(["Stop", "SubagentStop"])(
    "%s enforces one conclusion across conflicting fields",
    (event) => {
      const response = {
        decision: "block",
        reason: "Validation failed in app.ts.\n1. Fix app.ts.\n2. Run a long checklist.",
        stopReason: "Ignore this secondary issue.",
        systemMessage: "Diagnostic text. ".repeat(500),
      }
      normalizeStopDispatchResponseInPlace(response, event)
      const conclusion = "Validation failed in app.ts.\nFix app.ts."
      expect(response.reason).toBe(conclusion)
      expect(response.systemMessage).toBe(conclusion)
      expect(response.stopReason).toBe(conclusion)
      expect(stopHookOutputSchema.safeParse(response).success).toBe(true)
    }
  )

  test("an oversized advisory stays non-blocking", () => {
    const response = { systemMessage: "This is a long message. ".repeat(100) }
    normalizeStopDispatchResponseInPlace(response, "Stop")
    expect(response.systemMessage.length).toBeLessThanOrEqual(300)
    expect(response).not.toHaveProperty("decision")
  })

  test("preserves the only reported cause before removing nested Stop context", () => {
    const response: Record<string, any> = {
      decision: "block",
      hookSpecificOutput: { hookEventName: "Stop", additionalContext: "Fix the missing export." },
    }
    normalizeStopDispatchResponseInPlace(response, "Stop")
    expect(response.reason).toBe("Fix the missing export.")
    expect(response.hookSpecificOutput).toBeUndefined()
    const missing: Record<string, any> = { decision: "block" }
    normalizeStopDispatchResponseInPlace(missing, "Stop")
    expect(missing.reason).not.toBe(DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT)
    expect(missing.decision).toBe("block")
  })

  test("a short checklist still presents one action across all visible fields", () => {
    const response = {
      reason: "1. Resolve conflicts.\n2. Push changes.",
      additionalContext: "Stale detail. ".repeat(100),
    }
    normalizeStopDispatchResponseInPlace(response, "Stop")
    expect(response.reason).toBe("Resolve conflicts.")
    expect(response.additionalContext).toBe(response.reason)
  })
})
