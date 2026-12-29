import { bundledHookManifest, hookIdentifier } from "../manifest.ts"
import { getHookSpecificOutput } from "../utils/hook-specific-output.ts"
import { buildDenialReportGuidance } from "../utils/inline-hook-helpers.ts"
import { isDeny } from "./engine.ts"

let builtInHooks: Set<string> | undefined

/** Execution records name inline hooks without the `.ts` that `hookIdentifier` adds. */
function hookName(hookFile: string): string {
  return hookFile.replace(/\.ts$/, "")
}

/**
 * Plugins and projects can add their own hooks, and a complaint about one of those does not
 * belong in the swiz repository. Their inline hooks carry bare names just like swiz's, so only
 * the full bundle can tell them apart. The host agent's manifest can omit another agent's task
 * hooks. Build the set lazily because hooks and dispatch import each other.
 */
export function isBuiltInHook(name: string): boolean {
  builtInHooks ??= new Set(
    bundledHookManifest.flatMap((group) =>
      group.hooks.map((hook) => hookName(hookIdentifier(hook)))
    )
  )
  return builtInHooks.has(name)
}

/** The object and field that every agent formatter reads the denial reason from first. */
function denialReasonField(
  response: Record<string, any>
): { target: Record<string, any>; key: string } | null {
  const specific = getHookSpecificOutput(response) as Record<string, any> | undefined
  if (specific?.permissionDecision === "deny" && specific.permissionDecisionReason) {
    return { target: specific, key: "permissionDecisionReason" }
  }
  return typeof response.reason === "string" && response.reason
    ? { target: response, key: "reason" }
    : null
}

/**
 * Tell the agent where to report a PreToolUse denial that looks wrong.
 *
 * Call this only on a denial that is being delivered. A denial downgraded to advice let the call
 * through, so there is nothing to report. The visible `systemMessage` preview is left alone.
 */
export function appendDenialReportGuidance(response: Record<string, any>, hookFile: string): void {
  const name = hookName(hookFile)
  if (!isDeny(response) || !isBuiltInHook(name)) return
  const field = denialReasonField(response)
  if (!field) return
  field.target[field.key] = `${field.target[field.key]}\n\n${buildDenialReportGuidance(name)}`
}
