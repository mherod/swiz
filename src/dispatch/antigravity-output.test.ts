import { describe, expect, test } from "bun:test"
import { parseValidatedAgentDispatchWireJson } from "./dispatch-zod-surfaces.ts"

const events: Record<string, string> = {
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  userPromptSubmit: "PreInvocation",
  sessionStart: "SessionStart",
  stop: "Stop",
}

function wire(response: Record<string, unknown>, event = "preToolUse") {
  return parseValidatedAgentDispatchWireJson(response, event, events[event]!, "antigravity")
}

describe("Antigravity native output contracts", () => {
  test("delegates ordinary tool permission to the default policy", () => {
    expect(wire({})).toEqual({ decision: "allow" })
    expect(wire({ systemMessage: "Advice" })).toEqual({ decision: "allow", reason: "Advice" })
    expect(wire({ hookSpecificOutput: { permissionDecision: "allow" } })).toEqual({
      decision: "allow",
    })
  })

  test.each(["deny", "ask"])("preserves explicit %s permission decisions", (permissionDecision) => {
    expect(
      wire({ hookSpecificOutput: { permissionDecision, permissionDecisionReason: "Policy" } })
    ).toEqual({ decision: permissionDecision, reason: "Policy" })
  })

  test("projects an explicitly permitted native rewrite without granting permissions", () => {
    expect(
      wire({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { Path: "/repo/file", Content: "", Append: false },
        },
      })
    ).toEqual({ decision: "allow", overwrite: { Path: "/repo/file", Content: "", Append: false } })
  })

  test("rejects a rewrite without an explicit decision", () => {
    expect(() => wire({ hookSpecificOutput: { updatedInput: { Path: "/other" } } })).toThrow()
  })

  test("a denial drops conflicting rewrites and permission overrides", () => {
    expect(
      wire({
        decision: "block",
        reason: "Blocked",
        permissionOverrides: ["file(*)"],
        hookSpecificOutput: { permissionDecision: "allow", updatedInput: { Path: "/other" } },
      })
    ).toEqual({ decision: "deny", reason: "Blocked" })
  })

  test("a universal pre-tool stop becomes a tool denial", () => {
    expect(wire({ continue: false, stopReason: "Stop now" })).toEqual({
      decision: "deny",
      reason: "Stop now",
    })
  })

  test.each(["sessionStart", "userPromptSubmit"])(
    "injects native system context for %s",
    (event) => {
      expect(
        wire(
          { systemMessage: "Notice", hookSpecificOutput: { additionalContext: "Context" } },
          event
        )
      ).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "Notice\n\nContext" } }] })
    }
  )

  test("terminates a blocked model invocation with a visible error", () => {
    expect(wire({ decision: "block", reason: "Prompt blocked" }, "userPromptSubmit")).toEqual({
      terminationBehavior: "terminate",
      injectSteps: [{ errorMessage: { userMessage: "Prompt blocked" } }],
    })
  })

  test("keeps SessionStart advisory even when a generic hook tries to block", () => {
    expect(wire({ decision: "block", reason: "Notice", continue: false }, "sessionStart")).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: "Notice" } }],
    })
  })

  test("a stop blocker requests continuation using Antigravity's decision", () => {
    expect(wire({ decision: "block", reason: "Finish the task", continue: true }, "stop")).toEqual({
      decision: "continue",
      reason: "Finish the task",
    })
  })

  test.each([
    { continue: true, reason: "Done" },
    { continue: false, stopReason: "Stop" },
  ])("does not restart an allowed or explicitly stopped turn: %j", (response) => {
    expect(wire(response, "stop")).toEqual({ decision: "allow" })
  })

  test("post-tool output is observational and empty", () => {
    expect(wire({ decision: "block", systemMessage: "Already ran" }, "postToolUse")).toEqual({})
  })

  test("rejects mismatched event tags", () => {
    expect(() => wire({ hookSpecificOutput: { hookEventName: "Stop" } })).toThrow()
    expect(() =>
      parseValidatedAgentDispatchWireJson({}, "preToolUse", "Stop", "antigravity")
    ).toThrow()
  })
})
