import { z } from "zod"
import { hookBaseSchema } from "../schemas.ts"
import { stripActionRequiredFooter } from "../stop-feedback.ts"

export const PRE_SKILL_SHELL_COMMAND = "PreSkillShellCommand"
export const PRE_SKILL_MINIMUM_CLAUDE_VERSION = "2.1.332"

/** Local compatibility contract until the pinned schema package includes this event. */
export const preSkillShellCommandInputSchema = hookBaseSchema.extend({
  hook_event_name: z.literal(PRE_SKILL_SHELL_COMMAND),
  tool_name: z.enum(["Bash", "PowerShell"]),
  tool_input: z.looseObject({ command: z.string().min(1) }),
  tool_use_id: z.string().min(1),
  command_name: z.string().min(1),
  command_source: z.string().min(1),
  invoked_by: z.enum(["user", "claude", "other"]),
})

export type PreSkillShellCommandInput = z.infer<typeof preSkillShellCommandInputSchema>

const SKIPPED_COMMAND =
  "This command did not run, so its result is unknown. The skill author can revise the command."

export function preSkillShellCommandDeny(reason: string): Record<string, any> {
  // The policy, dispatch strategy and wire adapter can all format the same denial.
  const detail = stripActionRequiredFooter(reason)
  return {
    hookSpecificOutput: {
      hookEventName: PRE_SKILL_SHELL_COMMAND,
      permissionDecision: "deny",
      permissionDecisionReason: detail.endsWith(SKIPPED_COMMAND)
        ? detail
        : `${detail}\n\n${SKIPPED_COMMAND}`,
    },
  }
}

function responseReason(output: Record<string, any>, fallback: string): string {
  const candidates = [
    output.hookSpecificOutput?.permissionDecisionReason,
    output.reason,
    output.stopReason,
    output.error,
  ]
  return candidates.find((value) => typeof value === "string" && value.trim()) ?? fallback
}

function requestsInputRewrite(output: Record<string, any>): boolean {
  return [output, output.hookSpecificOutput].some(
    (value) =>
      value && (Object.hasOwn(value, "updatedInput") || Object.hasOwn(value, "modifiedInput"))
  )
}

function blocksInjectedCommand(output: Record<string, any>): boolean {
  if (["block", "deny"].includes(output.decision)) return true
  if (["deny", "ask", "defer"].includes(output.hookSpecificOutput?.permissionDecision)) return true
  return requestsInputRewrite(output)
}

/** This event can veto a command, but cannot grant permission or change its arguments. */
export function formatPreSkillShellCommandOutput(output: Record<string, any>): Record<string, any> {
  if (output.continue === false) {
    return {
      continue: false,
      stopReason: responseReason(output, "Skill invocation stopped by a Swiz hook."),
    }
  }
  if (typeof output.error === "string" && output.error) {
    return preSkillShellCommandDeny(`Swiz could not check this injected command: ${output.error}`)
  }
  if (blocksInjectedCommand(output)) {
    return preSkillShellCommandDeny(
      responseReason(
        output,
        "Injected skill commands cannot request approval or rewrite input. Run the command through an ordinary tool call after the skill loads."
      )
    )
  }
  const context = output.hookSpecificOutput?.additionalContext
  const message = output.systemMessage
  return {
    ...(typeof message === "string" && message ? { systemMessage: message } : {}),
    ...(typeof context === "string" && context
      ? {
          hookSpecificOutput: {
            hookEventName: PRE_SKILL_SHELL_COMMAND,
            additionalContext: context,
          },
        }
      : {}),
  }
}

/** Event-tagged passes distinguish current dispatchers from an older daemon's empty reply. */
export function formatPreSkillShellCommandWireOutput(
  output: Record<string, any>
): Record<string, any> {
  const result = formatPreSkillShellCommandOutput(output)
  if (result.continue !== false) {
    result.hookSpecificOutput ??= { hookEventName: PRE_SKILL_SHELL_COMMAND }
  }
  return result
}

export function preSkillShellCommandRecoveryOutput(
  output: Record<string, any>
): Record<string, any> {
  if (output.continue === false) return formatPreSkillShellCommandOutput(output)
  const detail = [output.hookSpecificOutput?.additionalContext, output.systemMessage].find(
    (value) => typeof value === "string" && value.trim()
  )
  return preSkillShellCommandDeny(
    `Swiz could not complete injected-command checks. ${responseReason(output, detail ?? "Retry after the hook service is available.")}`
  )
}
