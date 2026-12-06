import { describe, expect, test } from "bun:test"
import {
  CodexPostToolUseStdoutSchema,
  CodexPreToolUseStdoutSchema,
  CodexSessionStartStdoutSchema,
} from "agent-hook-schemas/codex"
import { sanitizeHookOutputForAgent } from "../utils/hook-output-agent-compat.ts"
import { useTempDir } from "../utils/test-utils.ts"
import { parseValidatedAgentDispatchWireJson } from "./dispatch-zod-surfaces.ts"
import { PreToolUseStrategy } from "./preToolUseStrategy.ts"

const temp = useTempDir("swiz-codex-output-")

function wire(response: Record<string, any>, event = "preToolUse", name = "PreToolUse") {
  return parseValidatedAgentDispatchWireJson(response, event, name, "codex")
}

function rewrite(input: Record<string, any>) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: input,
      modifiedInput: input,
    },
  }
}

describe("Codex hook wire contracts", () => {
  test("keeps the allow decision Codex requires for an input rewrite", () => {
    const original = rewrite({ command: "echo safe", values: [0, false, null] })
    const sanitized = sanitizeHookOutputForAgent(original, "codex")
    expect(sanitized.hookSpecificOutput.permissionDecision).toBe("allow")
    const output = wire(original)
    expect(output.hookSpecificOutput).toEqual({
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: original.hookSpecificOutput.updatedInput,
    })
    expect(CodexPreToolUseStdoutSchema.safeParse(output).success).toBe(true)
    expect(original.hookSpecificOutput.modifiedInput).toBeDefined()
  })

  test("advice alone never grants permission", () => {
    const output = wire({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        permissionDecisionReason: "Review the generated files.",
      },
    })
    expect(output.hookSpecificOutput.permissionDecision).toBeUndefined()
    expect(output.hookSpecificOutput.additionalContext).toBe("Review the generated files.")
  })

  test("projects a denial onto supported fields without losing its meaning", () => {
    const output = wire({
      decision: "block",
      reason: "Approval is required.",
      resolution: "human-required",
      ok: false,
      continue: false,
      stopReason: "Approval is required.",
      suppressOutput: true,
      hookExecutions: [{ file: "guard.ts" }],
    })
    expect(output).toEqual({ decision: "block", reason: "Approval is required." })
    expect(CodexPreToolUseStdoutSchema.safeParse(output).success).toBe(true)
  })

  test("rejects an envelope tagged for another event", () => {
    expect(() =>
      wire({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: "Wrong event" } })
    ).toThrow()
  })

  test("rejects an input rewrite without its required explicit decision", () => {
    expect(() =>
      wire({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          updatedInput: { command: "echo safe" },
        },
      })
    ).toThrow()
  })

  test("turns unsupported ask decisions into an actionable denial", () => {
    const output = wire({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: "Ask the owner before running this action.",
      },
    })
    expect(output.decision).toBe("block")
    expect(output.hookSpecificOutput.permissionDecision).toBe("deny")
    expect(output.reason).toBe("Ask the owner before running this action.")
  })

  test("converts a stop-processing signal into a supported pre-tool block", () => {
    const output = wire({ continue: false, stopReason: "Resolve the policy requirement." })
    expect(output).toEqual({ decision: "block", reason: "Resolve the policy requirement." })
  })

  test("post-tool feedback uses its own output schema", () => {
    const output = wire(
      {
        decision: "block",
        reason: "Review the result.",
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Review the result.",
          additionalContext: "The command has already run.",
        },
      },
      "postToolUse",
      "PostToolUse"
    )
    expect(CodexPostToolUseStdoutSchema.safeParse(output).success).toBe(true)
    expect(output.decision).toBe("block")
    expect(output.hookSpecificOutput).toEqual({
      hookEventName: "PostToolUse",
      additionalContext: "The command has already run.",
    })
  })

  test("session context does not leak unsupported top-level reason fields", () => {
    const output = wire(
      {
        reason: "Session setup completed.",
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: "Session guidance",
        },
      },
      "sessionStart",
      "SessionStart"
    )
    expect(CodexSessionStartStdoutSchema.safeParse(output).success).toBe(true)
    expect(output.hookSpecificOutput.additionalContext).toBe("Session guidance")
    expect(output.reason).toBeUndefined()
  })

  test("permission-request advice leaves the native approval flow undecided", () => {
    expect(
      wire(
        {
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            additionalContext: "Review the approval reason",
          },
        },
        "permissionRequest",
        "PermissionRequest"
      )
    ).toEqual({ systemMessage: "Review the approval reason" })
  })

  test("permission-request denials survive canonical projection", () => {
    const output = wire(
      {
        decision: "block",
        reason: "Policy denied",
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow" },
        },
      },
      "permissionRequest",
      "PermissionRequest"
    )
    expect(output.hookSpecificOutput).toEqual({
      hookEventName: "PermissionRequest",
      decision: { behavior: "deny", message: "Policy denied" },
    })
  })

  test("permission-request rewrites are rejected instead of silently approving original arguments", () => {
    expect(() =>
      wire(
        {
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: {
              behavior: "allow",
              updatedInput: { command: "different" },
            },
          },
        },
        "permissionRequest",
        "PermissionRequest"
      )
    ).toThrow()
  })

  test.each(["PreCompact", "PostCompact"])("uses common native output for %s", (event) => {
    const canonical = event[0]!.toLowerCase() + event.slice(1)
    expect(
      wire(
        {
          continue: false,
          stopReason: "Policy",
          hookSpecificOutput: { hookEventName: event, additionalContext: "Context" },
        },
        canonical,
        event
      )
    ).toEqual({ continue: false, stopReason: "Policy", systemMessage: "Context" })
  })
})

describe("PreToolUse input rewrite delivery", () => {
  async function dispatch(outputs: Record<string, any>[]) {
    return new PreToolUseStrategy().execute({
      canonicalEvent: "preToolUse",
      hookEventName: "PreToolUse",
      cwd: await temp.create(),
      agentId: "codex",
      enrichedPayloadStr: JSON.stringify({
        tool_name: "Read",
        tool_input: { file_path: "original.ts" },
        _agent: "codex",
      }),
      filteredGroups: [
        {
          event: "preToolUse",
          matcher: "Read",
          hooks: outputs.map((output, index) => ({
            hook: { name: `rewrite-contract-${index}`, event: "preToolUse", run: () => output },
          })),
        },
      ],
    })
  }

  test("carries a rewrite from the hook through aggregation to the native wire", async () => {
    const output = wire(await dispatch([rewrite({ file_path: "safe.ts" })]))
    expect(output.hookSpecificOutput.permissionDecision).toBe("allow")
    expect(output.hookSpecificOutput.updatedInput).toEqual({ file_path: "safe.ts" })
  })

  test("a denial wins over every input rewrite", async () => {
    const output = wire(
      await dispatch([
        rewrite({ file_path: "safe.ts" }),
        { decision: "block", reason: "Resolve the policy requirement." },
      ])
    )
    expect(output.decision).toBe("block")
    expect(output.hookSpecificOutput?.updatedInput).toBeUndefined()
  })

  test("later rewrites replace the whole argument object without hybrid fields", async () => {
    const output = wire(
      await dispatch([
        rewrite({ file_path: "first.ts", obsolete: true, values: [1, 2] }),
        rewrite({ file_path: "last.ts", values: [] }),
      ])
    )
    expect(output.hookSpecificOutput.updatedInput).toEqual({ file_path: "last.ts", values: [] })
  })

  test("supports the legacy modifiedInput alias without leaking it onto the wire", () => {
    const output = wire({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        modifiedInput: {},
      },
    })
    expect(output.hookSpecificOutput).toEqual({
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: {},
    })
  })
})
