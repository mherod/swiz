import { describe, expect, test } from "bun:test"
import { GeminiHookCommandOutputSchema } from "agent-hook-schemas/gemini"
import {
  assertNormalizedDispatchPayload,
  parseValidatedAgentDispatchWireJson,
} from "./dispatch-zod-surfaces.ts"

function wire(response: Record<string, any>, event = "preToolUse", name = "BeforeTool") {
  const output = parseValidatedAgentDispatchWireJson(response, event, name, "gemini")
  expect(GeminiHookCommandOutputSchema.safeParse(output).success).toBe(true)
  return output
}

describe("Gemini native hook output", () => {
  test("delivers canonical tool denials through the native decision field", () => {
    expect(
      wire({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Resolve the prerequisite.",
        },
        resolution: "human-required",
      })
    ).toEqual({ decision: "deny", reason: "Resolve the prerequisite." })
  })

  test("rewrites arbitrary JSON arguments without granting permission", () => {
    const updatedInput = {
      command: "echo safe",
      count: 0,
      enabled: false,
      nested: { values: [null] },
    }
    expect(
      wire({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput,
        },
      })
    ).toEqual({ hookSpecificOutput: { tool_input: updatedInput } })
  })

  test("accepts arbitrary Gemini tool arguments at the inbound dispatch boundary", () => {
    const payload = {
      hook_event_name: "BeforeTool",
      tool_name: "mcp_inventory_search",
      tool_input: { command: false, description: 0, nested: { values: [null, ""] } },
    }
    expect(assertNormalizedDispatchPayload("preToolUse", payload).tool_input).toEqual(
      payload.tool_input
    )
  })

  test("a denial takes precedence over an argument rewrite", () => {
    expect(
      wire({
        decision: "block",
        reason: "Approval required.",
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { command: "echo safe" },
        },
      })
    ).toEqual({ decision: "deny", reason: "Approval required." })
  })

  test("does not lose an unsupported approval request", () => {
    expect(
      wire({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: "Ask the owner.",
        },
      })
    ).toEqual({ decision: "deny", reason: "Ask the owner." })
  })

  test("tool blocking does not terminate the entire agent loop", () => {
    expect(wire({ continue: false, stopReason: "Correct the tool call." })).toEqual({
      decision: "deny",
      reason: "Correct the tool call.",
    })
  })

  test("rejects a rewrite without an explicit allow decision", () => {
    expect(() =>
      wire({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          updatedInput: { command: "echo safe" },
        },
      })
    ).toThrow()
  })

  test("preserves a notice-only advisory without granting permission", () => {
    expect(
      wire({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecisionReason: "Review the result.",
        },
      })
    ).toEqual({ systemMessage: "Review the result." })
  })

  test.each([
    ["postToolUse", "PostToolUse", "AfterTool"],
    ["userPromptSubmit", "UserPromptSubmit", "BeforeAgent"],
    ["sessionStart", "SessionStart", "SessionStart"],
  ])("delivers context through %s without a foreign event discriminator", (event, tag, name) => {
    expect(
      wire(
        { hookSpecificOutput: { hookEventName: tag, additionalContext: "Project guidance." } },
        event,
        name
      )
    ).toEqual({ hookSpecificOutput: { additionalContext: "Project guidance." } })
  })

  test("replaces a blocked tool result with actionable feedback", () => {
    expect(
      wire({ decision: "block", reason: "Do not use this result." }, "postToolUse", "AfterTool")
    ).toEqual({ decision: "deny", reason: "Do not use this result." })
  })

  test("rejects a response to request another agent turn", () => {
    expect(
      wire(
        { continue: true, decision: "block", reason: "Finish the verification." },
        "stop",
        "AfterAgent"
      )
    ).toEqual({ decision: "deny", reason: "Finish the verification." })
    expect(wire({ continue: true, reason: "All checks completed." }, "stop", "AfterAgent")).toEqual(
      {}
    )
  })

  test("keeps an explicit session stop distinct from an agent retry", () => {
    expect(
      wire({ continue: false, stopReason: "User action required." }, "stop", "AfterAgent")
    ).toEqual({ continue: false, stopReason: "User action required." })
  })

  test("preserves the prompt when the canonical response explicitly stops the turn", () => {
    expect(
      wire({ continue: false, reason: "Resume after approval." }, "userPromptSubmit", "BeforeAgent")
    ).toEqual({ continue: false, reason: "Resume after approval." })
  })

  test.each([
    ["sessionEnd", "SessionEnd"],
    ["notification", "Notification"],
    ["preCompact", "PreCompress"],
  ])("keeps %s advisory-only", (event, name) => {
    expect(
      wire({ continue: false, decision: "block", reason: "Status recorded." }, event, name)
    ).toEqual({ systemMessage: "Status recorded." })
  })

  test("does not claim session startup can be blocked", () => {
    expect(
      wire(
        { continue: false, decision: "block", reason: "Session guidance." },
        "sessionStart",
        "SessionStart"
      )
    ).toEqual({ systemMessage: "Session guidance." })
  })

  test("rejects a mismatched dispatch event or nested event tag", () => {
    expect(() => wire({}, "preToolUse", "AfterTool")).toThrow()
    expect(() => wire({ hookSpecificOutput: { hookEventName: "PostToolUse" } })).toThrow()
  })
})
