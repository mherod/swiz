import { describe, expect, test } from "bun:test"
import { CursorHookOutputSchemas } from "agent-hook-schemas/cursor"
import { mergeDependencyGuidance } from "./dependency-guidance-fast-path.ts"
import { parseValidatedAgentDispatchWireJson } from "./dispatch-zod-surfaces.ts"

function wire(response: Record<string, any>, event = "preToolUse", name = event) {
  return parseValidatedAgentDispatchWireJson(response, event, name, "cursor")
}

describe("Cursor native hook output", () => {
  test.each(["preToolUse", "beforeShellExecution"])("delivers a denial through %s", (name) => {
    const output = wire(
      {
        decision: "block",
        reason: "Resolve the prerequisite.",
        resolution: "human-required",
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
      },
      "preToolUse",
      name
    )
    expect(output).toEqual({ permission: "deny", agent_message: "Resolve the prerequisite." })
    expect(CursorHookOutputSchemas[name as "preToolUse"].safeParse(output).success).toBe(true)
  })

  test("preserves an explicit rewrite with false, zero and empty values", () => {
    const updatedInput = { command: "echo safe", count: 0, enabled: false, values: [] }
    expect(
      wire({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput,
        },
      })
    ).toEqual({ permission: "allow", updated_input: updatedInput })
  })

  test("does not grant permission for advisory output", () => {
    const output = wire({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        additionalContext: "Review the result.",
      },
    })
    expect(output.permission).toBeUndefined()
    expect(CursorHookOutputSchemas.preToolUse.safeParse(output).success).toBe(true)
  })

  test("does not execute original arguments when a shell-only event cannot apply a rewrite", () => {
    const output = wire(
      {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { command: "echo safe" },
        },
      },
      "preToolUse",
      "beforeShellExecution"
    )
    expect(output.permission).toBe("deny")
    expect(output.updated_input).toBeUndefined()
    expect(output.agent_message).toContain("corrected tool arguments")
  })

  test("a denial takes precedence over a rewrite", () => {
    const output = wire({
      decision: "block",
      reason: "Approval required.",
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: { command: "echo safe" },
      },
    })
    expect(output.permission).toBe("deny")
    expect(output.updated_input).toBeUndefined()
  })

  test("converts unenforced ask into deny for generic tool hooks", () => {
    const input = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: "Ask the owner.",
      },
    }
    expect(wire(input).permission).toBe("deny")
    expect(wire(input, "preToolUse", "beforeShellExecution").permission).toBe("ask")
  })

  test.each(["postToolUse", "postToolUseFailure"])(
    "delivers recovery context through %s",
    (event) => {
      expect(
        wire(
          {
            hookSpecificOutput: {
              hookEventName: event === "postToolUse" ? "PostToolUse" : "PostToolUseFailure",
              additionalContext: "Retry with the installed package manager.",
            },
          },
          event
        )
      ).toEqual({ additional_context: "Retry with the installed package manager." })
    }
  )

  test.each(["stop", "subagentStop"])("requests continued work through %s", (event) => {
    const output = wire(
      { decision: "block", reason: "Finish the requested verification.", continue: true },
      event
    )
    expect(output).toEqual({ followup_message: "Finish the requested verification." })
    expect(wire({ continue: true, reason: "All checks completed." }, event)).toEqual({})
  })

  test("blocks prompt submission with the native continuation field", () => {
    expect(
      wire(
        { decision: "block", reason: "Resolve the project setting." },
        "userPromptSubmit",
        "beforeSubmitPrompt"
      )
    ).toEqual({ continue: false, user_message: "Resolve the project setting." })
  })

  test("does not turn an explicit session stop into a follow-up turn", () => {
    expect(wire({ continue: false, stopReason: "User action required." }, "stop")).toEqual({})
  })

  test("denies subagent creation through the native permission field", () => {
    expect(
      wire({ decision: "block", reason: "Resolve the delegation requirement." }, "subagentStart")
    ).toEqual({ permission: "deny", user_message: "Resolve the delegation requirement." })
  })

  test("compaction notices use only the supported user message", () => {
    expect(
      wire({ systemMessage: "Preserve the task state.", decision: "block" }, "preCompact")
    ).toEqual({ user_message: "Preserve the task state." })
  })

  test("replaces MCP output only after a successful tool result", () => {
    const output = wire(
      {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          updatedMCPToolOutput: { count: 0, enabled: false },
        },
      },
      "postToolUse"
    )
    expect(output).toEqual({ updated_mcp_tool_output: { count: 0, enabled: false } })
    expect(CursorHookOutputSchemas.postToolUse.safeParse(output).success).toBe(true)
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

  test("sends session context without claiming to block session creation", () => {
    expect(
      wire(
        {
          continue: false,
          reason: "Session guidance",
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: "Project context",
          },
        },
        "sessionStart"
      )
    ).toEqual({ additional_context: "Project context\n\nSession guidance" })
  })

  test.each([
    ["postToolUse", "afterShellExecution"],
    ["sessionEnd", "sessionEnd"],
    ["notification", "afterAgentResponse"],
  ])("omits unsupported observational output for %s/%s", (event, name) => {
    expect(wire({ systemMessage: "Logged", reason: "Done" }, event, name)).toEqual({})
  })

  test("rejects an output envelope or dispatch event belonging to another event", () => {
    expect(() =>
      wire({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: "Wrong" } })
    ).toThrow()
    expect(() => wire({}, "preToolUse", "stop")).toThrow()
  })

  test("merges native recovery guidance without reintroducing a canonical envelope", () => {
    const response = { additional_context: "Other advice" }
    const guidance = { additional_context: "Recovery advice" }
    const merged = mergeDependencyGuidance(response, guidance)
    expect(merged).toEqual({ additional_context: "Other advice\n\nRecovery advice" })
    expect(mergeDependencyGuidance(merged, guidance)).toBe(merged)
    expect(response.additional_context).toBe("Other advice")
  })
})
