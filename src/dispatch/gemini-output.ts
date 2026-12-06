import { GeminiHookCommandOutputSchema } from "agent-hook-schemas/gemini"
import { z } from "zod"

type Output = Record<string, any>

const EVENTS: Record<string, string> = {
  preToolUse: "BeforeTool",
  postToolUse: "AfterTool",
  userPromptSubmit: "BeforeAgent",
  stop: "AfterAgent",
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  notification: "Notification",
  preCompact: "PreCompress",
}

function joinText(...values: unknown[]): string | undefined {
  const texts = values.filter(
    (value): value is string => typeof value === "string" && !!value.trim()
  )
  return [...new Set(texts)].join("\n\n") || undefined
}

function commonOutput(response: Output): Output {
  const output: Output = {}
  for (const key of ["systemMessage", "suppressOutput"]) {
    if (response[key] !== undefined) output[key] = response[key]
  }
  return output
}

function isDenied(response: Output): boolean {
  return (
    response.decision === "block" ||
    response.decision === "deny" ||
    response.hookSpecificOutput?.permissionDecision === "deny"
  )
}

function reason(response: Output): string {
  return (
    joinText(
      response.hookSpecificOutput?.permissionDecisionReason,
      response.reason,
      response.stopReason,
      response.systemMessage,
      response.hookSpecificOutput?.additionalContext
    ) ?? "Resolve the hook requirement before retrying this action."
  )
}

function addContext(response: Output, output: Output): void {
  const specific = response.hookSpecificOutput
  const additionalContext = joinText(
    specific?.additionalContext,
    specific?.permissionDecisionReason
  )
  if (additionalContext) output.hookSpecificOutput = { additionalContext }
}

function applyToolRewrite(specific: Output | undefined, output: Output): void {
  const rewritten = specific?.updatedInput ?? specific?.modifiedInput
  if (rewritten !== undefined) {
    z.literal("allow").parse(specific?.permissionDecision)
    // Gemini merges tool_input without needing a permission override.
    output.hookSpecificOutput = { tool_input: rewritten }
  }
}

function toolOutput(response: Output): Output {
  const output = commonOutput(response)
  const specific = response.hookSpecificOutput
  // Gemini documents allow/deny. Do not silently allow an unrepresentable approval request.
  if (isDenied(response) || response.continue === false || specific?.permissionDecision === "ask") {
    return { ...output, decision: "deny", reason: reason(response) }
  }
  applyToolRewrite(specific, output)
  const message = joinText(
    output.systemMessage,
    specific?.additionalContext,
    specific?.permissionDecisionReason
  )
  if (message) output.systemMessage = message
  return output
}

function actionOutput(response: Output): Output {
  const output = commonOutput(response)
  addContext(response, output)
  if (isDenied(response)) Object.assign(output, { decision: "deny", reason: reason(response) })
  if (response.continue === false) {
    output.continue = false
    if (response.stopReason !== undefined) output.stopReason = response.stopReason
    if (response.reason !== undefined) output.reason = response.reason
  }
  return output
}

function promptOutput(response: Output): Output {
  const output = actionOutput(response)
  if (response.continue === false && !output.reason) output.reason = reason(response)
  return output
}

function afterToolOutput(response: Output): Output {
  const output = actionOutput(response)
  const tail = response.hookSpecificOutput?.tailToolCallRequest
  if (tail !== undefined)
    output.hookSpecificOutput = { ...output.hookSpecificOutput, tailToolCallRequest: tail }
  return output
}

function stopOutput(response: Output): Output {
  const output = commonOutput(response)
  if (response.continue === false) {
    return { ...output, continue: false, stopReason: response.stopReason ?? reason(response) }
  }
  if (isDenied(response)) Object.assign(output, { decision: "deny", reason: reason(response) })
  const clearContext = response.hookSpecificOutput?.clearContext
  if (clearContext !== undefined) output.hookSpecificOutput = { clearContext }
  return output
}

function advisoryOutput(response: Output, event: string): Output {
  const output = commonOutput(response)
  const specific = response.hookSpecificOutput
  const message = joinText(
    response.systemMessage,
    response.reason,
    response.stopReason,
    event === "SessionStart" ? undefined : specific?.additionalContext,
    event === "SessionStart" ? undefined : specific?.permissionDecisionReason
  )
  if (message) output.systemMessage = message
  if (event === "SessionStart") addContext(response, output)
  return output
}

const FORMATTERS: Record<string, (response: Output, event: string) => Output> = {
  BeforeTool: toolOutput,
  AfterTool: afterToolOutput,
  BeforeAgent: promptOutput,
  AfterAgent: stopOutput,
}

/** Convert the canonical envelope to the documented Gemini event contract at the wire boundary. */
export function formatGeminiHookOutput(
  response: Output,
  canonicalEvent: string,
  hookEventName: string
): Output {
  const event = EVENTS[canonicalEvent]
  if (!event) return response
  z.enum([canonicalEvent, event]).parse(hookEventName)
  const tag = response.hookSpecificOutput?.hookEventName
  if (tag !== undefined)
    z.enum([
      canonicalEvent,
      canonicalEvent[0]!.toUpperCase() + canonicalEvent.slice(1),
      event,
    ]).parse(tag)
  const output = (FORMATTERS[event] ?? advisoryOutput)(response, event)
  return GeminiHookCommandOutputSchema.parse(output)
}
