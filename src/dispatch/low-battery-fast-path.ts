import { mayExecuteShell } from "../utils/shell-execution.ts"

/** PreToolUse may time out or skip the daemon for subagents. Check power first
 * so neither path can start a known heavy job on a depleted battery. */
export async function tryLowBatteryFastPath(
  canonicalEvent: string,
  hookEventName: string,
  payload: Record<string, any>
): Promise<Record<string, any> | null> {
  if (canonicalEvent !== "preToolUse" || !mayExecuteShell(payload)) return null
  const { default: hook } = await import("../../hooks/pretooluse-low-battery.ts")
  const result = await hook.run(payload)
  if (!("hookSpecificOutput" in result) || result.hookSpecificOutput?.permissionDecision !== "deny")
    return null

  const { applyHookSettingFilters } = await import("./filters.ts")
  const groups = await applyHookSettingFilters(
    [{ event: hook.event, matcher: hook.matcher, hooks: [{ hook }] }],
    payload
  )
  if (groups.length === 0) return null
  const [{ detectCurrentAgentFromHookPayload }, { parseValidatedAgentDispatchWireJson }] =
    await Promise.all([import("../agent-paths.ts"), import("./dispatch-zod-surfaces.ts")])
  return parseValidatedAgentDispatchWireJson(
    result,
    canonicalEvent,
    hookEventName,
    detectCurrentAgentFromHookPayload(payload)?.id
  )
}
