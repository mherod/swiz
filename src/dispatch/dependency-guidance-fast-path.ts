import { isShellTool } from "../tool-matchers.ts"
import { isSubagentSession } from "./subagent-detect.ts"

async function sessionRunsGuidance(payload: Record<string, any>): Promise<boolean> {
  const [{ isGitRepo }, { readSwizSettings }] = await Promise.all([
    import("../git-helpers.ts"),
    import("../settings.ts"),
  ])
  const [isRepo, settings] = await Promise.all([
    isGitRepo(payload.cwd ?? process.cwd()),
    readSwizSettings(),
  ])
  return isRepo && (!isSubagentSession(payload) || settings.relaxSubagentHooks === false)
}

/** Prepare only the pure recovery advice, so daemon failures cannot discard it. */
export async function prepareDependencyGuidance(
  canonicalEvent: string,
  hookEventName: string,
  payload: Record<string, any>
): Promise<Record<string, any> | null> {
  if (canonicalEvent !== "postToolUse" && canonicalEvent !== "postToolUseFailure") return null
  if (!isShellTool(payload.tool_name ?? "")) return null
  const { default: hook } = await import("../../hooks/posttooluse-dependency-setup.ts")
  const { hookOutputSchema, postToolUseHookInputSchema } = await import("../schemas.ts")
  const output = hookOutputSchema.parse(await hook.run(postToolUseHookInputSchema.parse(payload)))
  if (!output.hookSpecificOutput?.additionalContext) return null

  if (!(await sessionRunsGuidance(payload))) return null
  const { applyHookSettingFilters } = await import("./filters.ts")
  const groups = await applyHookSettingFilters(
    [{ event: canonicalEvent, matcher: hook.matcher, hooks: [{ hook }] }],
    payload
  )
  if (!groups.length) return null
  const [{ parseValidatedAgentDispatchWireJson }, { detectCurrentAgentFromHookPayload }] =
    await Promise.all([import("./dispatch-zod-surfaces.ts"), import("../agent-paths.ts")])
  return parseValidatedAgentDispatchWireJson(
    output,
    canonicalEvent,
    hookEventName,
    detectCurrentAgentFromHookPayload(payload)?.id
  )
}

function mergeCursorGuidance(
  response: Record<string, any>,
  additional: string
): Record<string, any> {
  const existing = response.additional_context
  if (typeof existing === "string" && existing.includes(additional)) return response
  return {
    ...response,
    additional_context: existing ? `${existing}\n\n${additional}` : additional,
  }
}

function mergeCanonicalGuidance(
  response: Record<string, any>,
  guidance: Record<string, any>
): Record<string, any> {
  const additional = guidance.hookSpecificOutput?.additionalContext
  if (typeof additional !== "string" || !additional) return response
  const existing = response.hookSpecificOutput?.additionalContext
  if (typeof existing === "string" && existing.includes(additional)) return response
  return {
    ...response,
    hookSpecificOutput: {
      ...guidance.hookSpecificOutput,
      ...response.hookSpecificOutput,
      additionalContext: existing ? `${existing}\n\n${additional}` : additional,
    },
  }
}

/** Preserve all normal decisions and side effects; add missing advice only once. */
export function mergeDependencyGuidance(
  response: Record<string, any>,
  guidance: Record<string, any> | null
): Record<string, any> {
  if (!guidance) return response
  if (typeof guidance.additional_context === "string" && guidance.additional_context) {
    return mergeCursorGuidance(response, guidance.additional_context)
  }
  return mergeCanonicalGuidance(response, guidance)
}
