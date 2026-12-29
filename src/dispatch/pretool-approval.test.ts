import { describe, expect, test } from "bun:test"
import { hookSpecificOutputSchema } from "../schemas.ts"
import { useTempDir } from "../utils/test-utils.ts"
import { parseValidatedAgentDispatchWireJson } from "./dispatch-zod-surfaces.ts"
import { PreToolUseStrategy } from "./preToolUseStrategy.ts"

const temp = useTempDir("swiz-pretool-approval-")

function approval(reason?: string) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      ...(reason ? { permissionDecisionReason: reason } : {}),
    },
  }
}

async function dispatch(agentId: string, outputs: Record<string, any>[], toolName = "Read") {
  const hookEventName =
    agentId === "gemini" ? "BeforeTool" : agentId === "cursor" ? "preToolUse" : "PreToolUse"
  const response = await new PreToolUseStrategy().execute({
    canonicalEvent: "preToolUse",
    hookEventName,
    cwd: await temp.create(),
    agentId,
    enrichedPayloadStr: JSON.stringify({
      tool_name: toolName,
      tool_input: { file_path: "original.ts" },
      _agent: agentId,
    }),
    filteredGroups: [
      {
        event: "preToolUse",
        matcher: toolName,
        hooks: outputs.map((output, index) => ({
          hook: { name: `approval-contract-${index}`, event: "preToolUse", run: () => output },
        })),
      },
    ],
  })
  return parseValidatedAgentDispatchWireJson(response, "preToolUse", hookEventName, agentId)
}

describe("PreToolUse approval delivery", () => {
  test("the shared output schema accepts explicit approval requests", () => {
    expect(
      hookSpecificOutputSchema.parse(approval("Ask first.").hookSpecificOutput).permissionDecision
    ).toBe("ask")
    expect(hookSpecificOutputSchema.safeParse({ permissionDecision: "unknown" }).success).toBe(
      false
    )
  })
  test.each(["claude", "codex", "cursor", "gemini"])(
    "preserves approval requests through %s aggregation",
    async (agent) => {
      const output = await dispatch(agent, [
        approval("Ask the owner."),
        {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            updatedInput: { file_path: "safe.ts" },
          },
        },
      ])
      const permission =
        output.permission ?? output.hookSpecificOutput?.permissionDecision ?? output.decision
      expect(permission).toBe(agent === "claude" ? "ask" : "deny")
      expect(JSON.stringify(output)).toContain("Ask the owner.")
      expect(JSON.stringify(output)).not.toContain("safe.ts")
    }
  )

  test("a hard denial still wins over an approval request", async () => {
    const output = await dispatch("gemini", [
      approval("Ask the owner."),
      { decision: "block", reason: "This operation is forbidden." },
    ])
    expect(output.decision).toBe("deny")
    expect(output.reason).toContain("This operation is forbidden.")
  })

  test("preserves the first request in manifest order", async () => {
    const output = await dispatch("claude", [
      approval("First approval."),
      approval("Second approval."),
    ])
    expect(output.hookSpecificOutput.permissionDecisionReason).toBe("First approval.")
  })

  test("does not downgrade explicit approval for a file edit", async () => {
    const output = await dispatch("claude", [approval("Approve this file change.")], "Edit")
    expect(output.hookSpecificOutput.permissionDecision).toBe("ask")
  })

  test("gives a reasonless approval request actionable feedback", async () => {
    const output = await dispatch("gemini", [approval()])
    expect(output.decision).toBe("deny")
    expect(output.reason).toContain("approval")
  })
})
