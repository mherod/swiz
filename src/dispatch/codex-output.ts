import {
  CodexPermissionRequestStdoutSchema,
  CodexPostCompactStdoutSchema,
  CodexPostToolUseStdoutSchema,
  CodexPreCompactStdoutSchema,
  CodexPreToolUseStdoutSchema,
  CodexSessionEndStdoutSchema,
  CodexSessionStartStdoutSchema,
  CodexStopStdoutSchema,
  CodexSubagentStartStdoutSchema,
  CodexSubagentStopStdoutSchema,
  CodexUserPromptSubmitStdoutSchema,
} from "agent-hook-schemas/codex"
import { pick } from "lodash-es"
import { z } from "zod"
import { renderStopFinding, STOP_MESSAGE_LIMIT } from "../stop-feedback.ts"
import { feedbackFits, projectPostToolMessages } from "./codex-tool-feedback.ts"
import { limitStopText } from "./dispatch-wire.ts"

interface CodexOutputContract {
  eventName: string
  schema: { parse(value: object): object }
  fields: readonly string[]
  specificFields?: readonly string[]
}

const COMMON_FIELDS = ["continue", "stopReason", "systemMessage", "suppressOutput"]
const BLOCK_FIELDS = [...COMMON_FIELDS, "decision", "reason"]
const CONTEXT_FIELDS = ["additionalContext"]

/** Runtime-supported fields, narrowed further than the release's parse-only schema. */
const CONTRACTS: Record<string, CodexOutputContract> = {
  preToolUse: {
    eventName: "PreToolUse",
    schema: CodexPreToolUseStdoutSchema,
    fields: ["decision", "reason", "systemMessage"],
    specificFields: [
      "permissionDecision",
      "permissionDecisionReason",
      "updatedInput",
      "additionalContext",
    ],
  },
  postToolUse: {
    eventName: "PostToolUse",
    schema: CodexPostToolUseStdoutSchema,
    fields: ["decision", "reason", "continue", "stopReason", "systemMessage"],
    specificFields: CONTEXT_FIELDS,
  },
  permissionRequest: {
    eventName: "PermissionRequest",
    schema: CodexPermissionRequestStdoutSchema,
    fields: ["systemMessage"],
    specificFields: ["decision"],
  },
  sessionStart: {
    eventName: "SessionStart",
    schema: CodexSessionStartStdoutSchema,
    fields: COMMON_FIELDS,
    specificFields: CONTEXT_FIELDS,
  },
  userPromptSubmit: {
    eventName: "UserPromptSubmit",
    schema: CodexUserPromptSubmitStdoutSchema,
    fields: BLOCK_FIELDS,
    specificFields: CONTEXT_FIELDS,
  },
  stop: { eventName: "Stop", schema: CodexStopStdoutSchema, fields: BLOCK_FIELDS },
  subagentStop: {
    eventName: "SubagentStop",
    schema: CodexSubagentStopStdoutSchema,
    fields: BLOCK_FIELDS,
  },
  subagentStart: {
    eventName: "SubagentStart",
    schema: CodexSubagentStartStdoutSchema,
    fields: ["systemMessage"],
    specificFields: CONTEXT_FIELDS,
  },
  preCompact: {
    eventName: "PreCompact",
    schema: CodexPreCompactStdoutSchema,
    fields: COMMON_FIELDS,
  },
  postCompact: {
    eventName: "PostCompact",
    schema: CodexPostCompactStdoutSchema,
    fields: COMMON_FIELDS,
  },
  sessionEnd: {
    eventName: "SessionEnd",
    schema: CodexSessionEndStdoutSchema,
    fields: COMMON_FIELDS,
  },
}

function copySpecificOutput(
  response: Record<string, any>,
  output: Record<string, any>,
  contract: CodexOutputContract,
  canonicalEvent: string
): void {
  const specific = response.hookSpecificOutput
  if (!specific) return
  if (specific.hookEventName !== undefined) {
    z.enum([contract.eventName, canonicalEvent]).parse(specific.hookEventName)
  }
  const fields = pick(specific, contract.specificFields ?? [])
  if (Object.keys(fields).length > 0) {
    output.hookSpecificOutput = { hookEventName: contract.eventName, ...fields }
  }
  if (!contract.specificFields?.includes("additionalContext") && specific.additionalContext) {
    output.systemMessage = [output.systemMessage, specific.additionalContext]
      .filter(Boolean)
      .join("\n\n")
  }
}

function normalizeUnsupportedAsk(output: Record<string, any>): void {
  const specific = output.hookSpecificOutput
  if (specific?.permissionDecision === "ask") {
    specific.permissionDecision = "deny"
    specific.permissionDecisionReason ||= "This action requires approval before it can run."
  }
}

function discardBlockedRewrite(output: Record<string, any>): void {
  const specific = output.hookSpecificOutput
  if (output.decision !== "block" || !specific) return
  delete specific.updatedInput
  if (specific.permissionDecision === "allow") delete specific.permissionDecision
}

function normalizePreToolDecision(
  response: Record<string, any>,
  output: Record<string, any>
): void {
  normalizeUnsupportedAsk(output)
  const specific = output.hookSpecificOutput
  if (response.continue === false || specific?.permissionDecision === "deny") {
    output.decision = "block"
    output.reason ||=
      specific?.permissionDecisionReason ?? response.stopReason ?? "Blocked by Swiz hook."
  }
  discardBlockedRewrite(output)
  if (specific?.updatedInput !== undefined) z.literal("allow").parse(specific.permissionDecision)
}

function normalizePermissionRequestDecision(
  response: Record<string, any>,
  output: Record<string, any>
): void {
  const specific = response.hookSpecificOutput
  if (
    response.decision !== "block" &&
    response.continue !== false &&
    specific?.permissionDecision !== "deny"
  )
    return
  output.hookSpecificOutput = {
    hookEventName: "PermissionRequest",
    decision: {
      behavior: "deny",
      message:
        response.reason ??
        specific?.permissionDecisionReason ??
        response.stopReason ??
        "Blocked by Swiz hook.",
    },
  }
}

function boundedStopMessage(message: string): string {
  const limited = limitStopText(message)
  if (message.length <= STOP_MESSAGE_LIMIT && feedbackFits(limited)) return limited
  const summary = renderStopFinding("stop", message.replaceAll("\t", " "))
  if (feedbackFits(summary)) return summary

  // Full-width words can still wrap beyond the budget after the character limit.
  // Shorten the cause at word boundaries, keeping the suggested command intact.
  const [cause, action] = summary.split(/\r\n?|\n|\u2028|\u2029/, 2)
  const words = (cause ?? "").split(/\s+/)
  while (words.length > 1) {
    words.pop()
    const shorter = [`${words.join(" ")}…`, action].filter(Boolean).join("\n")
    if (feedbackFits(shorter)) return shorter
  }
  return action && feedbackFits(action) ? action : "Review the full finding in the Swiz hook log."
}

/** Codex Desktop shows the entire response. Send the finding once, in its native field. */
function projectStopMessage(output: Record<string, any>, error?: string): void {
  if (error) output.systemMessage = error
  // A successful check without an advisory should not raise a new UI notification.
  let field = "reason"
  if (output.continue === false) field = "stopReason"
  else if (output.decision !== "block" && output.systemMessage) field = "systemMessage"
  const message = output[field] || output.reason || output.stopReason || output.systemMessage
  delete output.reason
  delete output.stopReason
  delete output.systemMessage
  if (!message) return
  output[field] = boundedStopMessage(message)
}

function projectEventOutput(
  canonicalEvent: string,
  response: Record<string, any>,
  output: Record<string, any>
): void {
  if (canonicalEvent === "preToolUse") normalizePreToolDecision(response, output)
  if (canonicalEvent === "postToolUse") projectPostToolMessages(output, response.error)
  if (canonicalEvent === "permissionRequest") normalizePermissionRequestDecision(response, output)
  if (["stop", "subagentStop"].includes(canonicalEvent)) projectStopMessage(output, response.error)
}

/** Project canonical Swiz output only at the wire boundary; never emit Zod's compatibility defaults. */
export function formatCodexHookOutput(
  response: Record<string, any>,
  canonicalEvent: string,
  hookEventName: string
): Record<string, any> {
  const contract = CONTRACTS[canonicalEvent]
  if (!contract) return response
  z.enum([contract.eventName, canonicalEvent]).parse(hookEventName)
  const output = pick(response, contract.fields)
  if (output.decision === "approve") delete output.decision
  if (output.decision === "deny") output.decision = "block"
  copySpecificOutput(response, output, contract, canonicalEvent)
  projectEventOutput(canonicalEvent, response, output)
  if (!contract.fields.includes("reason") && response.reason && !output.systemMessage) {
    output.systemMessage = response.reason
  }
  contract.schema.parse(output)
  return output
}
