/**
 * Agent-visible vs internal fields on merged dispatch JSON.
 * Kept in a tiny module so engine, HTTP handlers, and Zod coercion can share it
 * without import cycles.
 */

import { omit } from "lodash-es"

export const INTERNAL_DISPATCH_RESPONSE_KEYS = ["hookExecutions", "_stopActions"] as const

/** Clone dispatch JSON without internal telemetry fields for agent-visible output. */
export function stripInternalDispatchFields(response: Record<string, any>): Record<string, any> {
  return omit(response, [...INTERNAL_DISPATCH_RESPONSE_KEYS])
}

export const STOP_OUTPUT_LINES = 20

/** Keep the opening context and final instruction, counting the omission notice as a line. */
export function limitStopText(text: string): string {
  const lines = text.split(/\r\n?|\n|\u2028|\u2029/)
  if (lines.length <= STOP_OUTPUT_LINES) return text
  const head = lines.slice(0, STOP_OUTPUT_LINES - 2)
  const omitted = lines.length - head.length - 1
  return [...head, `… ${omitted} lines omitted …`, lines.at(-1)].join("\n")
}

/** Apply after agent formatting, since some providers join several fields into one message. */
export function limitStopOutputInPlace(output: Record<string, any>): void {
  for (const key of [
    "reason",
    "stopReason",
    "systemMessage",
    "additionalContext",
    "followup_message",
    "error",
  ]) {
    if (typeof output[key] === "string") output[key] = limitStopText(output[key])
  }
  const specific = output.hookSpecificOutput
  if (typeof specific?.additionalContext === "string") {
    specific.additionalContext = limitStopText(specific.additionalContext)
  }
}
