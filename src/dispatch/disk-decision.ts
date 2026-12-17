import { MIN_AVAILABLE_MEMORY_BYTES } from "../utils/available-memory.ts"
import { MIN_FREE_DISK_BYTES } from "../utils/disk-space.ts"
import type { ResourceReadings } from "../utils/launch-resources.ts"
import {
  appendSummaryToJsonl,
  shouldCaptureIncomingPayloads,
  summarizeDispatchPayloadForJsonl,
} from "./incoming-capture.ts"

function decisionReasons(readings: ResourceReadings, result: string): string[] {
  const reasons: string[] = []
  for (const resource of ["disk", "memory"] as const) {
    const status = readings[resource].at(-1)?.status
    if (status && status !== "ok") reasons.push(`${resource}-${status}`)
  }
  if (reasons.length) return reasons
  if (result !== "pass") return ["evaluation-error"]
  return readings.memory.length ? [] : ["exempt"]
}

/** The preflight can return before daemon logging. Record its result without copying
 * command text, paths from argv, environment, stdout, or stderr. A full disk must
 * never turn a denial into a logging error. */
export async function recordDiskDecision(
  source: string,
  result: "pass" | "deny" | "disabled",
  payload: Record<string, unknown>,
  readings: ResourceReadings
): Promise<void> {
  if (!shouldCaptureIncomingPayloads()) return
  const env = payload._env as Record<string, unknown> | undefined
  if (env && !shouldCaptureIncomingPayloads(env)) return
  const ids: Record<string, string> = { trigger: `${source}:${result}` }
  for (const key of ["session_id", "tool_use_id", "tool_call_id", "_agent", "_swizDispatchId"]) {
    if (typeof payload[key] === "string") ids[key] = payload[key]
  }
  await appendSummaryToJsonl("diskSpace", {
    ...summarizeDispatchPayloadForJsonl(ids),
    minimumBytes: { disk: MIN_FREE_DISK_BYTES, memory: MIN_AVAILABLE_MEMORY_BYTES },
    disk: readings.disk,
    memory: readings.memory,
    reasons: decisionReasons(readings, result),
  }).catch(() => {})
}
