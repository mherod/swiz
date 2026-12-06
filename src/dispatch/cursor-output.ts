import { type CursorHookEventName, CursorHookOutputSchemas } from "agent-hook-schemas/cursor"
import { z } from "zod"

type Output = Record<string, any>

const EVENTS: Record<string, readonly CursorHookEventName[]> = {
  preToolUse: ["preToolUse", "beforeShellExecution", "beforeMCPExecution"],
  postToolUse: ["postToolUse", "afterShellExecution", "afterMCPExecution"],
  postToolUseFailure: ["postToolUseFailure"],
  stop: ["stop"],
  subagentStop: ["subagentStop"],
  subagentStart: ["subagentStart"],
  sessionStart: ["sessionStart"],
  sessionEnd: ["sessionEnd"],
  userPromptSubmit: ["beforeSubmitPrompt"],
  preCompact: ["preCompact"],
  notification: ["afterAgentResponse"],
}

function context(response: Output): string | undefined {
  const specific = response.hookSpecificOutput
  const texts = [
    specific?.additionalContext,
    specific?.permissionDecisionReason,
    response.reason,
    response.stopReason,
    response.systemMessage,
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0)
  return [...new Set(texts)].join("\n\n") || undefined
}

function isBlocked(response: Output): boolean {
  return (
    response.decision === "block" ||
    response.decision === "deny" ||
    response.continue === false ||
    response.hookSpecificOutput?.permissionDecision === "deny"
  )
}

function toolOutput(response: Output, event: CursorHookEventName): Output {
  const specific = response.hookSpecificOutput
  const output: Output = {}
  const message = context(response)
  if (message) output.agent_message = message
  if (isBlocked(response)) output.permission = "deny"
  else if (specific?.permissionDecision === "ask") {
    // The generic hook parses ask but does not enforce it; the shell/MCP hooks do.
    output.permission = event === "preToolUse" ? "deny" : "ask"
  } else applyToolRewrite(specific, output, event)
  if (output.permission === "deny" && !output.agent_message) {
    output.agent_message = "Resolve the hook requirement before retrying this action."
  }
  return output
}

function applyToolRewrite(specific: Output | undefined, output: Output, event: string): void {
  const rewritten = specific?.updatedInput ?? specific?.modifiedInput
  if (rewritten === undefined) return
  z.literal("allow").parse(specific?.permissionDecision)
  if (event === "preToolUse") {
    output.permission = "allow"
    output.updated_input = rewritten
  } else {
    output.permission = "deny"
    output.agent_message = [
      output.agent_message,
      "The hook requested corrected tool arguments. Update the tool call before retrying.",
    ]
      .filter(Boolean)
      .join("\n\n")
  }
}

function feedbackOutput(response: Output, event: CursorHookEventName): Output {
  const output: Output = {}
  const message = context(response)
  if (message) output.additional_context = message
  const replacement = response.hookSpecificOutput?.updatedMCPToolOutput
  if (event === "postToolUse" && replacement !== undefined) {
    output.updated_mcp_tool_output = replacement
  }
  return output
}

function promptOutput(response: Output): Output {
  const output: Output = {}
  if (isBlocked(response)) output.continue = false
  else if (response.continue !== undefined) output.continue = response.continue
  const message = context(response)
  if (message) output.user_message = message
  return output
}

function subagentOutput(response: Output): Output {
  const output: Output = {}
  if (isBlocked(response) || response.hookSpecificOutput?.permissionDecision === "ask") {
    output.permission = "deny"
    output.user_message =
      context(response) ?? "Resolve the hook requirement before starting this subagent."
  }
  return output
}

function stopOutput(response: Output): Output {
  // A universal stop must not become a follow-up that starts the agent again.
  if (response.continue === false) return {}
  if (!isBlocked(response)) return {}
  return { followup_message: context(response) ?? "Complete the outstanding hook requirements." }
}

function sessionOutput(response: Output): Output {
  const output = feedbackOutput(response, "sessionStart")
  if (response.env !== undefined) output.env = response.env
  return output
}

const FORMATTERS: Partial<
  Record<CursorHookEventName, (response: Output, event: CursorHookEventName) => Output>
> = {
  preToolUse: toolOutput,
  beforeShellExecution: toolOutput,
  beforeMCPExecution: toolOutput,
  postToolUse: feedbackOutput,
  postToolUseFailure: feedbackOutput,
  beforeSubmitPrompt: promptOutput,
  subagentStart: subagentOutput,
  stop: stopOutput,
  subagentStop: stopOutput,
  sessionStart: sessionOutput,
  preCompact: (response) => (context(response) ? { user_message: context(response) } : {}),
}

/** 0.4.0 omits the documented failure context; reuse its existing string contract. */
const failureOutputSchema = CursorHookOutputSchemas.postToolUse.pick({ additional_context: true })

/** Keep canonical hook output internal; translate only the actual Cursor event's wire response. */
export function formatCursorHookOutput(
  response: Output,
  canonicalEvent: string,
  hookEventName: string
): Output {
  const events = EVENTS[canonicalEvent]
  if (!events) return response
  const event = z.enum(events).parse(hookEventName === canonicalEvent ? events[0] : hookEventName)
  const tag = response.hookSpecificOutput?.hookEventName
  if (tag !== undefined) {
    z.enum([
      canonicalEvent,
      canonicalEvent[0]!.toUpperCase() + canonicalEvent.slice(1),
      event,
    ]).parse(tag)
  }
  const output = FORMATTERS[event]?.(response, event) ?? {}
  const schema =
    event === "postToolUseFailure" ? failureOutputSchema : CursorHookOutputSchemas[event]
  return schema.parse(output) as Output
}
