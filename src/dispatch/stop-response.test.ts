import { describe, expect, test } from "bun:test"
import { stopHookOutputSchema } from "../schemas.ts"
import {
  DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT,
  normalizeStopDispatchResponseInPlace,
} from "./stop-response.ts"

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

  test.each([
    "Stop",
    "SubagentStop",
  ])("%s enforces one conclusion across conflicting fields", (event) => {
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
  })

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
