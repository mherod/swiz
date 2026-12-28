import { isShellTool } from "../tool-matchers.ts"
import { findInstallWithoutRegistry } from "../utils/dependency-commands.ts"
import { isSubagentSession } from "./subagent-detect.ts"

function hasRegistryViolation(canonicalEvent: string, payload: Record<string, any>): boolean {
  if (canonicalEvent !== "preToolUse" || !isShellTool(payload.tool_name ?? "")) return false
  const command = payload.tool_input?.command
  return typeof command === "string" && findInstallWithoutRegistry(command) !== null
}

async function sessionRunsRegistryGuard(payload: Record<string, any>): Promise<boolean> {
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

/**
 * This pure blocker must run before daemon transport: a timeout or open circuit
 * otherwise allows the download without ever checking its registry. Only a
 * candidate violation loads the hook graph; ordinary commands stay lightweight.
 */
export async function tryInstallRegistryFastPath(
  canonicalEvent: string,
  hookEventName: string,
  payload: Record<string, any>
): Promise<Record<string, any> | null> {
  if (!hasRegistryViolation(canonicalEvent, payload) || !(await sessionRunsRegistryGuard(payload)))
    return null
  const [{ default: hook }, { applyHookSettingFilters }, { shellHookInputSchema }] =
    await Promise.all([
      import("../../hooks/pretooluse-install-registry.ts"),
      import("./filters.ts"),
      import("../schemas.ts"),
    ])
  const groups = await applyHookSettingFilters(
    [{ event: hook.event, matcher: hook.matcher, hooks: [{ hook }] }],
    payload
  )
  if (groups.length === 0) return null

  const [
    { parseValidatedAgentDispatchWireJson },
    { detectCurrentAgentFromHookPayload },
    { appendDenialReportGuidance },
  ] = await Promise.all([
    import("./dispatch-zod-surfaces.ts"),
    import("../agent-paths.ts"),
    import("./denial-report-guidance.ts"),
  ])
  const denial = await hook.run(shellHookInputSchema.parse(payload))
  appendDenialReportGuidance(denial, hook.name)
  return parseValidatedAgentDispatchWireJson(
    denial,
    canonicalEvent,
    hookEventName,
    detectCurrentAgentFromHookPayload(payload)?.id
  )
}
