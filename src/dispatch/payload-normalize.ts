import { normalizeAntigravityTool } from "./antigravity-payload.ts"
import { normalizeCommonPayload } from "./client-payload.ts"

/** Synchronous entry point for the daemon, local execution and replay. */
export function normalizeAgentHookPayload(payload: Record<string, any>): void {
  normalizeAntigravityTool(payload)
  normalizeCommonPayload(payload)
}
