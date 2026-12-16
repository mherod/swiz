/**
 * Zod validation at dispatch boundaries: inbound JSON, per-event stdin envelopes,
 * enriched hook payload, and merged agent-visible responses.
 */

import { merge, unset } from "lodash-es"
import { z } from "zod"
import { debugLog } from "../debug.ts"
import {
  hookOutputSchema,
  notificationHookInputSchema,
  permissionRequestHookInputSchema,
  postCompactHookInputSchema,
  postToolUseFailureHookInputSchema,
  postToolUseHookInputSchema,
  preCommitHookInputSchema,
  preCompactHookInputSchema,
  prePushHookInputSchema,
  sessionEndHookInputSchema,
  sessionStartHookInputSchema,
  stopHookExtendedInputSchema,
  stopHookInputSchema,
  stopHookOutputSchema,
  subagentStartHookInputSchema,
  taskCompletedHookInputSchema,
  taskCreatedHookInputSchema,
  toolHookInputSchema,
  userPromptSubmitHookInputSchema,
} from "../schemas.ts"
import {
  sanitizeHookOutputForAgent,
  sanitizeHookOutputForCurrentAgent,
} from "../utils/hook-output-agent-compat.ts"
import { formatAntigravityHookOutput } from "./antigravity-output.ts"
import { formatCodexHookOutput } from "./codex-output.ts"
import { formatCursorHookOutput } from "./cursor-output.ts"
import { limitStopOutputInPlace, stripInternalDispatchFields } from "./dispatch-wire.ts"
import { formatGeminiHookOutput } from "./gemini-output.ts"
import {
  formatPreSkillShellCommandWireOutput,
  preSkillShellCommandInputSchema,
} from "./pre-skill-shell-command.ts"
import { isStopLikeDispatchEvent } from "./stop-response.ts"

/** Top-level dispatch stdin must be a JSON object (not array/primitive). */
export const dispatchInboundObjectSchema = z.record(z.string(), z.unknown())

const fallbackInboundSchema = dispatchInboundObjectSchema

/**
 * Per canonical dispatch route, validate normalized payload (after agent normalization + cwd/session backfills).
 * Unknown events use a plain object record schema.
 */
export const DISPATCH_CANONICAL_INBOUND_SCHEMAS: Record<string, z.ZodType<Record<string, any>>> = {
  preToolUse: toolHookInputSchema as z.ZodType<Record<string, any>>,
  preSkillShellCommand: preSkillShellCommandInputSchema,
  postToolUse: postToolUseHookInputSchema as z.ZodType<Record<string, any>>,
  postToolUseFailure: postToolUseFailureHookInputSchema as z.ZodType<Record<string, any>>,
  stop: stopHookInputSchema as z.ZodType<Record<string, any>>,
  subagentStop: stopHookExtendedInputSchema as z.ZodType<Record<string, any>>,
  sessionStart: sessionStartHookInputSchema as z.ZodType<Record<string, any>>,
  userPromptSubmit: userPromptSubmitHookInputSchema as z.ZodType<Record<string, any>>,
  preCompact: preCompactHookInputSchema as z.ZodType<Record<string, any>>,
  postCompact: postCompactHookInputSchema as z.ZodType<Record<string, any>>,
  permissionRequest: permissionRequestHookInputSchema as z.ZodType<Record<string, any>>,
  notification: notificationHookInputSchema as z.ZodType<Record<string, any>>,
  subagentStart: subagentStartHookInputSchema as z.ZodType<Record<string, any>>,
  taskCreated: taskCreatedHookInputSchema as z.ZodType<Record<string, any>>,
  taskCompleted: taskCompletedHookInputSchema as z.ZodType<Record<string, any>>,
  sessionEnd: sessionEndHookInputSchema as z.ZodType<Record<string, any>>,
  preCommit: preCommitHookInputSchema as z.ZodType<Record<string, any>>,
  prePush: prePushHookInputSchema as z.ZodType<Record<string, any>>,
}

/**
 * Render the first few zod issues as `field — message`, so a rejected payload names the
 * offending field in the dispatch failure log instead of only in `debugLog`.
 */
function describeZodIssues(zodError: z.ZodError, limit = 3): string {
  const issues = zodError.issues.slice(0, limit).map((issue) => {
    const path = issue.path.join(".")
    return path ? `${path} — ${issue.message}` : issue.message
  })
  if (issues.length === 0) return ""
  const more = zodError.issues.length - issues.length
  return `: ${issues.join("; ")}${more > 0 ? ` (+${more} more)` : ""}`
}

export class DispatchPayloadValidationError extends Error {
  override readonly name = "DispatchPayloadValidationError"
  constructor(
    readonly canonicalEvent: string,
    readonly zodError: z.ZodError
  ) {
    super(`Invalid dispatch payload for event "${canonicalEvent}"${describeZodIssues(zodError)}`)
  }
}

/**
 * Dispatch stdin must be valid JSON resolving to an object record (not array/primitive).
 * Fatal for every canonical route — no silent `{}` after parse failure.
 */
export function assertDispatchInboundNotParseError(
  canonicalEvent: string,
  parseError: boolean
): void {
  if (!parseError) return
  throw new DispatchPayloadValidationError(
    canonicalEvent,
    new z.ZodError([
      {
        code: z.ZodIssueCode.custom,
        path: [],
        message: "stdin must be valid JSON resolving to an object record",
      },
    ])
  )
}

/** Parse stdin JSON and require a top-level object record. */
export function parseDispatchPayloadString(payloadStr: string): {
  payload: Record<string, any>
  parseError: boolean
} {
  let raw: unknown
  try {
    raw = JSON.parse(payloadStr || "{}")
  } catch {
    return { payload: {}, parseError: true }
  }
  const r = dispatchInboundObjectSchema.safeParse(raw)
  if (!r.success) {
    debugLog("[dispatch] inbound JSON is not an object record:", r.error.flatten())
    return { payload: {}, parseError: true }
  }
  return { payload: r.data, parseError: false }
}

/**
 * Validate normalized dispatch payload for the route. On success, returns parsed data (coerced);
 * throws {@link DispatchPayloadValidationError} on failure.
 */
export function assertNormalizedDispatchPayload(
  canonicalEvent: string,
  payload: Record<string, any>
): Record<string, any> {
  const schema = DISPATCH_CANONICAL_INBOUND_SCHEMAS[canonicalEvent] ?? fallbackInboundSchema
  const r = schema.safeParse(payload)
  if (!r.success) {
    debugLog("[dispatch] normalized payload failed schema:", canonicalEvent, r.error.flatten())
    throw new DispatchPayloadValidationError(canonicalEvent, r.error)
  }
  return r.data as Record<string, any>
}

/** Enrichment must still yield an object record before hooks receive stdin. */
export function assertEnrichedDispatchPayloadRecord(value: unknown): Record<string, any> {
  return dispatchInboundObjectSchema.parse(value)
}

function replaceAgentKeysWithParsed(
  response: Record<string, any>,
  parsed: Record<string, any>
): void {
  const hookExec = response.hookExecutions
  for (const k of Object.keys(response)) unset(response, k)
  merge(response, parsed)
  if (hookExec !== undefined) response.hookExecutions = hookExec
}

/**
 * Replace agent-visible keys with `hookOutputSchema` / `stopHookOutputSchema` output.
 * Preserves `hookExecutions`. Skips coercion for internal timeout envelopes `{ error: string }`.
 */
export function coerceDispatchAgentEnvelopeInPlace(
  response: Record<string, any>,
  canonicalEvent: string,
  _hookEventName: string,
  agentId?: string | null
): void {
  if (canonicalEvent === "preSkillShellCommand") {
    replaceAgentKeysWithParsed(response, parsePreSkillWireOutput(response))
    return
  }
  if (typeof response.error === "string" && response.error.length > 0) {
    return
  }

  const agent = stripInternalDispatchFields(response)
  const compatibleAgent = agentId
    ? sanitizeHookOutputForAgent(agent, agentId)
    : sanitizeHookOutputForCurrentAgent(agent)

  if (isStopLikeDispatchEvent(canonicalEvent)) {
    const parsed = stopHookOutputSchema.parse(compatibleAgent) as Record<string, any>
    replaceAgentKeysWithParsed(response, parsed)
  } else {
    const parsed = hookOutputSchema.parse(compatibleAgent) as Record<string, any>
    replaceAgentKeysWithParsed(response, parsed)
  }
}

function parsePreSkillWireOutput(response: Record<string, any>): Record<string, any> {
  const formatted = formatPreSkillShellCommandWireOutput(stripInternalDispatchFields(response))
  return hookOutputSchema.parse(sanitizeHookOutputForAgent(formatted, "claude"))
}

/** Recheck Stop messages that bypass normal formatting, including older daemon responses. */
export function finalizeStopWireOutput(
  response: Record<string, any>,
  canonicalEvent: string,
  hookEventName: string,
  agentId?: string | null
): Record<string, any> {
  const output =
    agentId === "codex" ? formatCodexHookOutput(response, canonicalEvent, hookEventName) : response
  limitStopOutputInPlace(output)
  return output
}

/** Agent-visible JSON for HTTP/stdout — strip internals then parse to enforce schema. */
export function parseValidatedAgentDispatchWireJson(
  response: Record<string, any>,
  canonicalEvent: string,
  hookEventName: string,
  agentId?: string | null
): Record<string, any> {
  if (canonicalEvent === "preSkillShellCommand") return parsePreSkillWireOutput(response)
  const isStop = isStopLikeDispatchEvent(canonicalEvent)
  if (typeof response.error === "string" && response.error.length > 0) {
    const failure = z
      .object({ error: z.string().min(1) })
      .parse(stripInternalDispatchFields(response))
    if (agentId === "codex" && canonicalEvent === "postToolUse") {
      return formatCodexHookOutput(failure, canonicalEvent, hookEventName)
    }
    return isStop
      ? finalizeStopWireOutput(failure, canonicalEvent, hookEventName, agentId)
      : failure
  }
  const stripped = stripInternalDispatchFields(response)
  const agent = agentId
    ? sanitizeHookOutputForAgent(stripped, agentId)
    : sanitizeHookOutputForCurrentAgent(stripped)
  const schema = isStop ? stopHookOutputSchema : hookOutputSchema
  const parsed = schema.parse(agent) as Record<string, any>
  const output = formatAgentOutput(parsed, canonicalEvent, hookEventName, agentId)
  if (isStop) limitStopOutputInPlace(output)
  return output
}

function formatAgentOutput(
  parsed: Record<string, any>,
  canonicalEvent: string,
  hookEventName: string,
  agentId?: string | null
): Record<string, any> {
  if (agentId === "codex") return formatCodexHookOutput(parsed, canonicalEvent, hookEventName)
  if (agentId === "cursor") return formatCursorHookOutput(parsed, canonicalEvent, hookEventName)
  if (agentId === "gemini") return formatGeminiHookOutput(parsed, canonicalEvent, hookEventName)
  return agentId === "antigravity"
    ? formatAntigravityHookOutput(parsed, canonicalEvent, hookEventName)
    : parsed
}
