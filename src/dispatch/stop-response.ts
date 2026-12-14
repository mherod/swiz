/**
 * Stop / SubagentStop dispatch responses are normalized and validated against
 * {@link stopHookOutputSchema} in hooks/schemas.ts. After normalization the merged envelope always
 * sets `continue: true` and mirrors `reason` / `stopReason`; see `normalizeStopDispatchResponseInPlace`.
 */

import { unset } from "lodash-es"
import { stopHookOutputSchema } from "../schemas.ts"
import { renderStopFinding } from "../stop-feedback.ts"
import { mergeHookSpecificOutputClone } from "../utils/hook-specific-output.ts"
import { isBlock } from "./engine.ts"

/** Default context when stop hooks emit no agent-visible fields (after merge). */
export const DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT = "Stop hooks completed with no findings."

/** Lifecycle notices fill an otherwise empty Stop. Never append them to a selected finding. */
export function mergeLifecycleStopAdvisory(
  response: Record<string, any>,
  advisory: string | undefined
): void {
  if (
    !advisory?.trim() ||
    isBlock(response) ||
    response.reason !== DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT
  )
    return
  const message = renderStopFinding("stop-lifecycle-tasks", advisory)
  response.systemMessage = message
  response.reason = message
  response.stopReason = message
}

/** JSON-serializable values for pre-parse dispatch envelopes (avoids eslint `no-restricted-types` on `unknown`). */
type DispatchJsonValue = string | number | boolean | null | DispatchJsonValue[] | DispatchJsonRecord

/** Loose object shape for merged hook/dispatch JSON before {@link stopHookOutputSchema.parse}. */
type DispatchJsonRecord = { [key: string]: DispatchJsonValue }

export function isStopLikeDispatchEvent(canonicalEvent: string): boolean {
  return canonicalEvent === "stop" || canonicalEvent === "subagentStop"
}

function isPlainRecord(value: DispatchJsonValue | undefined): value is DispatchJsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Non-empty string after trim, or `null` if missing/blank. */
function trimmedNonEmpty(value: DispatchJsonValue | undefined): string | null {
  if (typeof value !== "string") return null
  const t = value.trim()
  return t.length > 0 ? t : null
}

function stopDispatchText(response: DispatchJsonRecord, blocked: boolean): string {
  const hso = response.hookSpecificOutput
  return (
    trimmedNonEmpty(response.reason) ??
    trimmedNonEmpty(response.stopReason) ??
    trimmedNonEmpty(response.systemMessage) ??
    trimmedNonEmpty(response.additionalContext) ??
    (isPlainRecord(hso) ? trimmedNonEmpty(hso.additionalContext) : null) ??
    (blocked ? "Review the blocking finding in the hook log." : DEFAULT_STOP_DISPATCH_ALLOW_CONTEXT)
  )
}

/** Final boundary for custom outputs. Every visible field must give the same conclusion. */
function backfillStopDispatchReasonFields(response: DispatchJsonRecord, blocked: boolean): void {
  const hso = response.hookSpecificOutput
  const reason = stopDispatchText(response, blocked)
  const message = renderStopFinding("stop", reason, response.resolution === "human-required")
  response.reason = message
  response.stopReason = message
  if ("systemMessage" in response) response.systemMessage = message
  if ("additionalContext" in response) response.additionalContext = message
  if (isPlainRecord(hso) && "additionalContext" in hso) hso.additionalContext = message
}

function stripStopHookSpecificOutput(envelope: DispatchJsonRecord): void {
  const hsoAfter = envelope.hookSpecificOutput
  if (isPlainRecord(hsoAfter)) {
    const name = typeof hsoAfter.hookEventName === "string" ? hsoAfter.hookEventName.trim() : ""
    if (name === "Stop" || name === "SubagentStop") {
      unset(envelope, "hookSpecificOutput")
    }
  }
}

/**
 * Ensures merged stop/subagentStop dispatch JSON satisfies {@link stopHookOutputSchema}.
 * Mutates `response` in place.
 *
 * Parameter is `object` so callers may pass `Record<string, any>` without a cast; internally
 * treated as {@link DispatchJsonRecord} until Zod validates.
 */
export function normalizeStopDispatchResponseInPlace(
  response: object,
  hookEventName: string
): void {
  const envelope = response as DispatchJsonRecord
  // `isBlock` treats `continue === false` as a block. Coercing `continue` to true first would
  // erase that signal and route real stops into the generic allow path — must snapshot first.
  const dispatchBlocked = isBlock(envelope)

  if (envelope.continue === false) {
    unset(envelope, "continue")
  }
  envelope.continue = true

  if (isPlainRecord(envelope.hookSpecificOutput)) {
    envelope.hookSpecificOutput = mergeHookSpecificOutputClone(
      envelope as Record<string, any>,
      hookEventName
    ) as DispatchJsonRecord
  }

  backfillStopDispatchReasonFields(envelope, dispatchBlocked)
  stripStopHookSpecificOutput(envelope)
  stopHookOutputSchema.parse(envelope)
}

/** Parse-only check for tests and diagnostics. */
export function safeParseStopDispatchResponse(
  response: DispatchJsonValue
): ReturnType<typeof stopHookOutputSchema.safeParse> {
  return stopHookOutputSchema.safeParse(response)
}
