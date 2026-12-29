import { describe, expect, spyOn, test } from "bun:test"
import { parseStuckStateEvents } from "../hooks/pretooluse-stuck-state.ts"
import { collectBlockedAttempts, evaluateInfraction } from "./infractions.ts"
import { extractLastAssistantText } from "./transcript-extract.ts"
import {
  collectCurrentSessionUsageEvents,
  hasAgentDirectlyReadOrInvokedSkill,
  registerDispatchSessionLines,
  releaseDispatchSessionLines,
} from "./transcript-summary.ts"

const timestamp = "2026-12-01T12:00:00.000Z"

function assistantCall(command: string): string {
  return JSON.stringify({
    timestamp,
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "call-1", name: "Bash", input: { command } }] },
  })
}

function resultLine(content: string): string {
  return JSON.stringify({
    timestamp,
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "call-1", is_error: true, content }] },
  })
}

function escapedMessage(line: string): string {
  return line.replace('"message"', '"mess\\u0061ge"')
}

describe("transcript readers reject irrelevant records before decoding", () => {
  test("large Codex results never enter message, call, or usage parsers", () => {
    const lines = ["function_call_output", "custom_tool_call_output"].map((type) =>
      JSON.stringify({
        timestamp,
        type: "response_item",
        payload: {
          type,
          call_id: "noise",
          output: `${String.fromCharCode(27)}[31m${"output ".repeat(150_000)}${JSON.stringify({ type: "assistant", message: {} })}`,
        },
      })
    )
    const key = "transcript-prefilter-output-test"
    registerDispatchSessionLines(key, lines)
    const jsonlParse = spyOn(Bun.JSONL, "parse")
    const jsonParse = spyOn(JSON, "parse")
    try {
      expect(extractLastAssistantText(lines)).toBe("")
      expect(collectBlockedAttempts(lines)).toEqual([])
      expect(evaluateInfraction(lines, { toolName: "Bash", key: "git status" }).level).toBe("none")
      expect(parseStuckStateEvents(lines)).toEqual([])
      expect(collectCurrentSessionUsageEvents(lines)).toEqual([])
      expect(
        hasAgentDirectlyReadOrInvokedSkill({ _transcriptSessionLinesKey: key }, "commit")
      ).toBe(false)
      expect(jsonlParse).not.toHaveBeenCalled()
      expect(jsonParse).not.toHaveBeenCalled()
    } finally {
      jsonlParse.mockRestore()
      jsonParse.mockRestore()
      releaseDispatchSessionLines(key)
    }
  })

  test.each([false, true])("preserves denial evidence with escaped message keys: %s", (escaped) => {
    const lines = [assistantCall("git push"), resultLine("PreToolUse:Bash hook error: denied")]
    const source = escaped ? lines.map(escapedMessage) : lines
    const attempts = collectBlockedAttempts(source)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]?.key).toBe("git push")
    expect(
      evaluateInfraction(source, { toolName: "Bash", key: "git push" }, Date.parse(timestamp)).level
    ).toBe("yellow")
  })

  test("preserves stuck-state failures and assistant text with Unicode-escaped keys", () => {
    const lines = [assistantCall("bun test"), resultLine("exit status 1")].map(escapedMessage)
    expect(parseStuckStateEvents(lines)).toEqual([
      { kind: "bash", commandKey: "bun test", failed: true, timestampMs: Date.parse(timestamp) },
    ])
    const text = escapedMessage(
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "Retained guidance" }] },
      })
    )
    expect(extractLastAssistantText([text, ...lines])).toBe("Retained guidance")
  })

  test.each([false, true])(
    "preserves Codex call forms and turn counts with escaped types: %s",
    (escaped) => {
      const entries = [
        { type: "event_msg", timestamp, payload: { type: "user_message" } },
        {
          type: "response_item",
          timestamp,
          payload: {
            type: "function_call",
            name: "exec_command",
            call_id: "one",
            arguments: JSON.stringify({ cmd: "git status" }),
          },
        },
        { type: "event_msg", timestamp, payload: { type: "user_message" } },
        {
          type: "response_item",
          timestamp,
          payload: {
            type: "custom_tool_call",
            name: "functions.exec",
            call_id: "two",
            input: "await tools.exec_command({cmd: 'git status'})",
          },
        },
      ]
      const lines = entries.map((entry) => {
        const line = JSON.stringify(entry).replaceAll('"type":', '"type" : ')
        return escaped ? line.replaceAll('"type"', '"t\\u0079pe"') : line
      })
      expect(
        collectCurrentSessionUsageEvents(lines).filter((event) => event.kind === "tool")
      ).toEqual([
        { kind: "tool", value: "exec_command", turnIndex: 1, timestamp },
        { kind: "tool", value: "functions.exec", turnIndex: 2, timestamp },
      ])
    }
  )

  test("still recognises direct skill reads through Codex calls", () => {
    const key = "transcript-prefilter-skill-test"
    registerDispatchSessionLines(key, [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "cat /skills/commit/SKILL.md" }),
        },
      }),
    ])
    try {
      expect(
        hasAgentDirectlyReadOrInvokedSkill({ _transcriptSessionLinesKey: key }, "commit")
      ).toBe(true)
    } finally {
      releaseDispatchSessionLines(key)
    }
  })
})
