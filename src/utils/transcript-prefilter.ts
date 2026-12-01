/**
 * Conservative lexical filters for readers that only consume selected transcript shapes.
 * Large Codex tool outputs otherwise get decoded repeatedly by unrelated inline hooks.
 * These are rejection filters, never validators: possible matches still use the JSON parser.
 * Escaped discriminator letters take the slow path. ANSI escapes in tool output do not:
 * only lowercase ASCII letters, hyphens, and underscores occur in the keys/values below.
 */
function mayMatch(line: string, pattern: RegExp): boolean {
  return pattern.test(line) || /\\u00(?:6[1-9a-f]|7[0-9a]|2d|5f)/i.test(line)
}

/** Claude-compatible readers require a message envelope; Codex payloads use another shape. */
export function mayContainTranscriptMessage(line: string): boolean {
  return mayMatch(line, /"message"\s*:/)
}

/** Tool-call readers accept Claude assistant blocks and both Codex call forms. */
export function mayContainTranscriptToolCall(line: string): boolean {
  return mayMatch(line, /"type"\s*:\s*"(?:assistant|function_call|custom_tool_call)"/)
}

/** Usage includes tool calls, user turns, and queued or attached skill expansions. */
export function mayContainTranscriptUsage(line: string): boolean {
  return mayMatch(
    line,
    /"type"\s*:\s*"(?:assistant|function_call|custom_tool_call|user|human|user_message|message|queue-operation|attachment)"/
  )
}
