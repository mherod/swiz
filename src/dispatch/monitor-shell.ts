function isShellMonitorPayload(payload: Record<string, any>): boolean {
  if (payload.tool_name !== "Monitor") return false
  if (payload._agent && payload._agent !== "claude") return false
  if (!["PreToolUse", "PermissionRequest"].includes(payload.hook_event_name)) return false
  const input = payload.tool_input
  return (
    input !== null &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    typeof input.command === "string" &&
    input.ws === undefined
  )
}

/** Claude aliases shell Monitor calls to Bash only for pre-tool and permission hooks. */
export function usesMonitorBashAlias(
  matcher: string | undefined,
  payload: Record<string, any> | undefined
): boolean {
  if (!matcher || !payload || !isShellMonitorPayload(payload)) return false
  const tokens = matcher.split("|").map((token) => token.trim())
  return tokens.includes("Bash") && !tokens.includes("Monitor")
}

/** Return a per-handler projection; the dispatch's native payload stays intact. */
export function projectMonitorBashPayload(payloadStr: string, matcher?: string): string | null {
  if (!matcher?.split("|").some((token) => token.trim() === "Bash")) return null
  try {
    const payload = JSON.parse(payloadStr)
    return usesMonitorBashAlias(matcher, payload)
      ? JSON.stringify({ ...payload, tool_name: "Bash" })
      : null
  } catch {
    return null
  }
}

function restrictSpecificOutput(specific: Record<string, any>): void {
  delete specific.updatedInput
  delete specific.modifiedInput
  if (specific.permissionDecision === "allow") {
    const reason = specific.permissionDecisionReason
    if (typeof reason === "string" && reason.trim()) {
      specific.additionalContext = [specific.additionalContext, reason].filter(Boolean).join("\n\n")
    }
    delete specific.permissionDecision
    delete specific.permissionDecisionReason
  }
  // PermissionRequest has a separate decision object; aliasing cannot grant it either.
  if (specific.decision?.behavior === "allow") delete specific.decision
  else if (specific.decision && typeof specific.decision === "object") {
    delete specific.decision.updatedInput
    delete specific.decision.updatedPermissions
  }
}

/** Bash aliases may deny or ask, but may not approve or rewrite a Monitor call. */
export function restrictMonitorBashOutput(
  output: Record<string, any> | null,
  projected: boolean
): Record<string, any> | null {
  if (!projected || !output) return output
  const result = structuredClone(output)
  delete result.updatedInput
  delete result.modifiedInput
  if (result.decision === "approve" || result.decision === "allow") delete result.decision
  const specific = result.hookSpecificOutput
  if (specific && typeof specific === "object" && !Array.isArray(specific)) {
    restrictSpecificOutput(specific)
  }
  return result
}
