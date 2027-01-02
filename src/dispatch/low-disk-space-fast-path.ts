import type { SwizHookOutput } from "../SwizHook.ts"
import type { ResourceReadings, ResourceShortage } from "../utils/launch-resources.ts"
import { mayExecuteShell } from "../utils/shell-execution.ts"
import { recordDiskDecision } from "./disk-decision.ts"

const EXECUTION_EVENTS = new Set(["preToolUse", "preSkillShellCommand", "permissionRequest"])

async function uncheckedCommandDenial() {
  const { preToolUseDeny } = await import("../SwizHook.ts")
  const { RESOURCE_CHECK_FAILED } = await import("../utils/launch-resources.ts")
  return preToolUseDeny(RESOURCE_CHECK_FAILED)
}

function denialReason(output: SwizHookOutput): string | undefined {
  return "hookSpecificOutput" in output
    ? output.hookSpecificOutput?.permissionDecisionReason
    : undefined
}

interface MeasuredShortage {
  shortage: ResourceShortage
  readings: ResourceReadings
}

async function evaluateResources(payload: Record<string, any>, measured?: MeasuredShortage) {
  const {
    default: hook,
    evaluateLowDiskSpace,
    formatResourceDenial,
  } = await import("../../hooks/pretooluse-low-disk-space.ts")
  const readings = measured?.readings ?? { disk: [], memory: [] }
  const decision = measured
    ? formatResourceDenial(payload, measured.shortage)
    : evaluateLowDiskSpace(payload, undefined, { readings })
  return { hook, readings, result: await decision.catch(uncheckedCommandDenial) }
}

/**
 * Check RAM and free disk before daemon timeouts can allow unchecked work.
 * Subagents share host memory. A Codex code block can run commands on
 * different volumes, so the hook must check each nested workdir separately.
 */
export async function tryLowDiskSpaceFastPath(
  canonicalEvent: string,
  hookEventName: string,
  payload: Record<string, any>,
  source = canonicalEvent,
  measured?: MeasuredShortage
): Promise<Record<string, any> | null> {
  if (!EXECUTION_EVENTS.has(canonicalEvent) || !mayExecuteShell(payload)) return null
  const { hook, readings, result } = await evaluateResources(payload, measured)
  const specific = "hookSpecificOutput" in result ? result.hookSpecificOutput : undefined
  if (specific?.permissionDecision !== "deny") {
    await recordDiskDecision(source, "pass", payload, readings)
    return null
  }

  const { applyHookSettingFilters } = await import("./filters.ts")
  const groups = await applyHookSettingFilters(
    [{ event: hook.event, matcher: hook.matcher, hooks: [{ hook }] }],
    payload
  )
  if (groups.length === 0) {
    await recordDiskDecision(source, "disabled", payload, readings)
    return null
  }

  // Only an enabled guard may start cleanup.
  const { withDiskRelief } = await import("../utils/disk-relief.ts")
  const denial = await withDiskRelief(result, readings, payload.cwd)
  const [{ detectCurrentAgentFromHookPayload }, { parseValidatedAgentDispatchWireJson }] =
    await Promise.all([import("../agent-paths.ts"), import("./dispatch-zod-surfaces.ts")])
  const output =
    canonicalEvent === "permissionRequest"
      ? {
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: { behavior: "deny", message: denialReason(denial) },
          },
        }
      : denial
  const response = parseValidatedAgentDispatchWireJson(
    output,
    canonicalEvent,
    hookEventName,
    detectCurrentAgentFromHookPayload(payload)?.id
  )
  await recordDiskDecision(source, "deny", payload, readings)
  return response
}
