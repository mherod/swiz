import { describe, expect, it } from "bun:test"
import {
  evaluatePosttoolusefailureRetryAdvisor,
  resetFailureStreaks,
} from "../../hooks/posttoolusefailure-retry-advisor.ts"
import {
  assertNormalizedDispatchPayload,
  parseValidatedAgentDispatchWireJson,
} from "./dispatch-zod-surfaces.ts"
import { normalizeAgentHookPayload } from "./payload-normalize.ts"

describe("normalizeAgentHookPayload", () => {
  it.each([
    ['{"exitCode":1,"output":"failed"}', { exitCode: 1, output: "failed" }],
    ["[0,false,null]", [0, false, null]],
    ["false", false],
    ["0", 0],
    ["null", null],
    ["", ""],
    ["plain output", "plain output"],
  ])("preserves Cursor tool output %s as canonical JSON or text", (tool_output, expected) => {
    const payload: Record<string, any> = {
      _agent: "cursor",
      hook_event_name: "postToolUse",
      tool_output,
    }
    normalizeAgentHookPayload(payload)
    expect(payload.tool_response).toEqual(expected)
    expect(assertNormalizedDispatchPayload("postToolUse", payload).tool_response).toEqual(expected)
  })

  it("preserves an existing canonical result and error, including false and empty text", () => {
    const payload: Record<string, any> = {
      tool_response: false,
      tool_output: "different",
      error: "",
      error_message: "different",
    }
    normalizeAgentHookPayload(payload)
    expect(payload.tool_response).toBe(false)
    expect(payload.error).toBe("")
  })

  it("carries native Cursor failure context through schema validation and the retry advisor", () => {
    resetFailureStreaks()
    const payload: Record<string, any> = {
      _agent: "cursor",
      conversation_id: "cursor-failure-contract",
      hook_event_name: "postToolUseFailure",
      tool_name: "Shell",
      tool_input: { command: "bun test" },
      error_message: "Permission denied",
      failure_type: "permission_denied",
      is_interrupt: false,
    }
    normalizeAgentHookPayload(payload)
    const normalized = assertNormalizedDispatchPayload("postToolUseFailure", payload)
    expect(normalized).toMatchObject({
      session_id: "cursor-failure-contract",
      error: "Permission denied",
      failure_type: "permission_denied",
      is_interrupt: false,
    })
    evaluatePosttoolusefailureRetryAdvisor(normalized)
    const advice = evaluatePosttoolusefailureRetryAdvisor(normalized)
    const output = parseValidatedAgentDispatchWireJson(
      advice,
      "postToolUseFailure",
      "postToolUseFailure",
      "cursor"
    )
    expect(output.additional_context).toContain("failed 2 times")
    resetFailureStreaks()
  })
  it("maps Cursor conversation_id and workspace_roots to session_id and cwd", () => {
    const payload: Record<string, any> = {
      conversation_id: "4ed177ce-8642-4533-a539-2746a66351bd",
      generation_id: "5b15e1e1-5a8a-4781-9e51-a1100e6f42ef",
      hook_event_name: "stop",
      workspace_roots: ["/Users/matthewherod/Development/swiz"],
      transcript_path: "/tmp/transcript.jsonl",
    }
    normalizeAgentHookPayload(payload)
    expect(payload.session_id).toBe("4ed177ce-8642-4533-a539-2746a66351bd")
    expect(payload.cwd).toBe("/Users/matthewherod/Development/swiz")
    expect(payload.conversation_id).toBe("4ed177ce-8642-4533-a539-2746a66351bd")
    expect(assertNormalizedDispatchPayload("stop", payload).hook_event_name).toBe("Stop")
  })

  it.each([
    ["stop", "Stop"],
    ["subagentStop", "SubagentStop"],
  ])("carries Cursor %s through input validation and native follow-up output", (event, name) => {
    const payload = { _agent: "cursor", hook_event_name: event, cwd: "/repo" }
    normalizeAgentHookPayload(payload)
    expect(assertNormalizedDispatchPayload(event, payload).hook_event_name).toBe(name)
    const reason = "Uncommitted changes in export.ts.\nReview the diff."
    expect(
      parseValidatedAgentDispatchWireJson(
        { continue: true, decision: "block", reason },
        event,
        event,
        "cursor"
      )
    ).toEqual({ followup_message: reason })
  })

  it("does not overwrite existing session_id", () => {
    const payload: Record<string, any> = {
      session_id: "prior-session",
      cwd: "/prior/cwd",
      conversation_id: "cursor-id",
      workspace_roots: ["/other"],
    }
    normalizeAgentHookPayload(payload)
    expect(payload.session_id).toBe("prior-session")
    expect(payload.cwd).toBe("/other")
  })

  it("keeps cwd when it lies under workspace_roots", () => {
    const payload: Record<string, any> = {
      cwd: "/repo/packages/foo",
      workspace_roots: ["/repo"],
    }
    normalizeAgentHookPayload(payload)
    expect(payload.cwd).toBe("/repo/packages/foo")
  })

  it("clears global Cursor user-data cwd when workspace_roots is absent", () => {
    const payload: Record<string, any> = {
      cwd: "/Users/someone/.cursor",
    }
    normalizeAgentHookPayload(payload)
    expect(payload.cwd).toBeUndefined()
  })

  it("sets _cwdCleared flag when clearing Cursor global cwd", () => {
    const payload: Record<string, any> = {
      cwd: "/Users/someone/.cursor",
    }
    normalizeAgentHookPayload(payload)
    expect(payload._cwdCleared).toBe(true)
  })

  it("maps Cursor beforeShellExecution shape to Bash + tool_input.command", () => {
    const payload: Record<string, any> = {
      conversation_id: "4ed177ce-8642-4533-a539-2746a66351bd",
      generation_id: "7324709e-7f5d-4e14-a8a2-08fe4c919273",
      model: "default",
      command: "cd /Users/matthewherod/Development/swiz && bun run typecheck 2>&1",
      cwd: "",
      sandbox: false,
      hook_event_name: "beforeShellExecution",
      cursor_version: "2.6.22",
      workspace_roots: ["/Users/matthewherod/Development/swiz"],
      user_email: "matthew.herod@gmail.com",
      transcript_path:
        "/Users/matthewherod/.cursor/projects/Users-matthewherod-Development-swiz/agent-transcripts/4ed177ce-8642-4533-a539-2746a66351bd/4ed177ce-8642-4533-a539-2746a66351bd.jsonl",
    }
    normalizeAgentHookPayload(payload)
    expect(payload.session_id).toBe("4ed177ce-8642-4533-a539-2746a66351bd")
    expect(payload.cwd).toBe("/Users/matthewherod/Development/swiz")
    expect(payload.tool_name).toBe("Bash")
    expect((payload.tool_input as { command: string }).command).toBe(
      "cd /Users/matthewherod/Development/swiz && bun run typecheck 2>&1"
    )
  })

  it("does not set Bash when tool_name is already present", () => {
    const payload: Record<string, any> = {
      tool_name: "mcp__x__y",
      command: "echo hi",
      workspace_roots: ["/proj"],
    }
    normalizeAgentHookPayload(payload)
    expect(payload.tool_name).toBe("mcp__x__y")
    expect(payload.tool_input).toBeUndefined()
  })

  it("adds sandbox to tool_input when Cursor sends sandbox: true", () => {
    const payload: Record<string, any> = {
      command: "npm test",
      cwd: "",
      workspace_roots: ["/repo"],
      sandbox: true,
    }
    normalizeAgentHookPayload(payload)
    expect((payload.tool_input as { sandbox?: boolean }).sandbox).toBe(true)
  })
})
