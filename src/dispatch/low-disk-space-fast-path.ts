import { detectCurrentAgentFromHookPayload } from "../agent-paths.ts"
import { MIN_FREE_DISK_SPACE } from "../utils/disk-space.ts"
import { mayExecuteShell } from "../utils/shell-execution.ts"
import { recordDiskDecision } from "./disk-decision.ts"

const EXECUTION_EVENTS = new Set(["preToolUse", "preSkillShellCommand", "permissionRequest"])

async function uncheckedCommandDenial() {
  const { preToolUseDeny } = await import("../SwizHook.ts")
  return preToolUseDeny(
    `Swiz could not verify the ${MIN_FREE_DISK_SPACE} free disk space requirement. Check the working directory and retry.`
  )
}

/**
 * Check the tool's filesystem before daemon timeouts can allow unchecked work.
 * Subagents share the same disk. A Codex code block can run commands on
 * different volumes, so the hook must check each nested workdir separately.
 */
export async function tryLowDiskSpaceFastPath(
  canonicalEvent: string,
  hookEventName: string,
  payload: Record<string, any>,
  source = canonicalEvent
): Promise<Record<string, any> | null> {
  if (!EXECUTION_EVENTS.has(canonicalEvent) || !mayExecuteShell(payload)) return null
  const { default: hook, evaluateLowDiskSpace } = await import(
    "../../hooks/pretooluse-low-disk-space.ts"
  )
  const result = await evaluateLowDiskSpace(payload).catch(uncheckedCommandDenial)
  const specific = "hookSpecificOutput" in result ? result.hookSpecificOutput : undefined
  if (specific?.permissionDecision !== "deny") {
    await recordDiskDecision(source, "pass", payload)
    return null
  }

  const { applyHookSettingFilters } = await import("./filters.ts")
  const groups = await applyHookSettingFilters(
    [{ event: hook.event, matcher: hook.matcher, hooks: [{ hook }] }],
    payload
  )
  if (groups.length === 0) {
    await recordDiskDecision(source, "disabled", payload)
    return null
  }

  const { parseValidatedAgentDispatchWireJson } = await import("./dispatch-zod-surfaces.ts")
  const output =
    canonicalEvent === "permissionRequest"
      ? {
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: { behavior: "deny", message: specific.permissionDecisionReason },
          },
        }
      : result
  const response = parseValidatedAgentDispatchWireJson(
    output,
    canonicalEvent,
    hookEventName,
    detectCurrentAgentFromHookPayload(payload)?.id
  )
  await recordDiskDecision(source, "deny", payload)
  return response
}
