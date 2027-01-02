import { describe, expect, test } from "bun:test"
import { normalizeClientPayload } from "./client-payload.ts"
import { normalizeAgentHookPayload } from "./payload-normalize.ts"

describe("dispatch client normalization", () => {
  const fixtures = {
    codex: { tool_name: "exec_command", tool_input: { cmd: "git status" } },
    cursor: { conversation_id: "session", command: "pwd", cwd: "/home/me/.cursor" },
    stop: { conversationId: "session", hookEventName: "Stop", continuationActive: false },
    antigravity: {
      workspacePaths: ["/project"],
      toolCall: { name: "read_file", id: "call", args: { Path: "/project/file.ts" } },
    },
    nativeEdit: {
      tool_name: "edit_file",
      tool_input: { Path: "a", Target: "x", Replacement: "y" },
    },
    legacyEdit: { tool_name: "write_to_file", tool_input: { TargetFile: "a", CodeContent: "x" } },
    malformed: { toolCall: { args: null }, tool_input: ["a"] },
  }

  test.each(Object.entries(fixtures))("matches daemon normalization for %s", async (_, input) => {
    const client = structuredClone(input)
    const daemon = structuredClone(input)
    await normalizeClientPayload(client)
    normalizeAgentHookPayload(daemon)
    expect(client).toEqual(daemon)
    normalizeAgentHookPayload(client)
    expect(client).toEqual(daemon)
  })
})
