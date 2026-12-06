import {
  AntigravityPostToolUseStdoutSchema,
  AntigravityPreToolUseStdoutSchema,
  AntigravityStopStdoutSchema,
} from "agent-hook-schemas/antigravity"
import { z } from "zod"

type Output = Record<string, any>

const EVENTS: Record<string, string> = {
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  userPromptSubmit: "PreInvocation",
  sessionStart: "SessionStart",
  stop: "Stop",
}

// agent-hook-schemas 0.4.0 lacks SessionStart and types these documented steps
// only as unknown pass-through keys. Validate the shapes we actually emit.
const contextOutputSchema = z.object({
  injectSteps: z
    .array(
      z.union([
        z.object({ systemMessage: z.object({ systemMessage: z.string() }) }),
        z.object({ errorMessage: z.object({ userMessage: z.string() }) }),
      ])
    )
    .optional(),
  terminationBehavior: z.literal("terminate").optional(),
})

function message(response: Output): string | undefined {
  const texts = [
    response.hookSpecificOutput?.permissionDecisionReason,
    response.reason,
    response.stopReason,
    response.systemMessage,
    response.hookSpecificOutput?.additionalContext,
  ].filter((value): value is string => typeof value === "string" && !!value.trim())
  return [...new Set(texts)].join("\n\n") || undefined
}

function isDenied(response: Output): boolean {
  return response.decision === "block" || response.hookSpecificOutput?.permissionDecision === "deny"
}

function addToolRewrite(specific: Output | undefined, output: Output): void {
  const rewritten = specific?.updatedInput ?? specific?.modifiedInput
  if (rewritten === undefined || output.decision === "deny") return
  z.literal("allow").parse(specific?.permissionDecision)
  output.overwrite = rewritten
}

function toolOutput(response: Output): Output {
  const specific = response.hookSpecificOutput
  const denied = isDenied(response) || response.continue === false
  // Native "allow" delegates to the default policy. "auto_approve" would bypass
  // an approval prompt and must never be synthesized from ordinary hook advice.
  const decision = denied ? "deny" : (specific?.permissionDecision ?? "allow")
  const output: Output = { decision }
  const reason = message(response)
  if (reason) output.reason = reason
  addToolRewrite(specific, output)
  return AntigravityPreToolUseStdoutSchema.parse(output)
}

function contextOutput(response: Output, event: string): Output {
  const blocked = event === "PreInvocation" && (isDenied(response) || response.continue === false)
  const text =
    message(response) ?? (blocked ? "Resolve the hook requirement before retrying." : undefined)
  if (!text) return {}
  return contextOutputSchema.parse({
    ...(blocked ? { terminationBehavior: "terminate" } : {}),
    injectSteps: [
      blocked
        ? { errorMessage: { userMessage: text } }
        : { systemMessage: { systemMessage: text } },
    ],
  })
}

function stopOutput(response: Output): Output {
  // Native "continue" asks the agent to run again; an explicit universal stop
  // must not accidentally restart the turn.
  const blocked = response.continue !== false && isDenied(response)
  return AntigravityStopStdoutSchema.parse(
    blocked
      ? {
          decision: "continue",
          reason: message(response) ?? "Finish the required work before stopping.",
        }
      : { decision: "allow" }
  )
}

/** Convert at the wire boundary; internal strategies keep canonical output. */
export function formatAntigravityHookOutput(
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
  if (event === "PreToolUse") return toolOutput(response)
  if (event === "PostToolUse") return AntigravityPostToolUseStdoutSchema.parse({})
  if (event === "Stop") return stopOutput(response)
  return contextOutput(response, event)
}
