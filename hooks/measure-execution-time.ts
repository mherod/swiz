import { join } from "node:path"
import { z } from "zod"
import { dispatchToolUseId } from "../src/dispatch/dispatch-id.ts"
import type { SwizHookOutput } from "../src/SwizHook.ts"
import type { PostToolHookInput, ToolHookInput } from "../src/schemas.ts"
import { resolveSafeSessionId } from "../src/session-id.ts"
import { TMP_ROOT } from "../src/temp-paths.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import { recordExecutionDuration } from "../src/utils/execution-timing.ts"
import { isBackgroundCommand } from "../src/utils/inline-hook-helpers.ts"

export interface ExecutionMeasurement {
  kind: "lint" | "test"
  label: "Lint" | "Test"
}

const startMarkerSchema = z.object({
  command: z.string(),
  startTime: z.number(),
  toolUseId: z.string().optional(),
})

function startMarkerPath(input: ToolHookInput, kind: ExecutionMeasurement["kind"]): string {
  const sessionId = resolveSafeSessionId(input.session_id) || "default"
  return join(TMP_ROOT, `swiz-${kind}-start-${sessionId}.json`)
}

/** Remember which call started a full check, so only that call can finish it. */
export async function markMeasurementStart(
  input: ToolHookInput,
  kind: ExecutionMeasurement["kind"],
  command: string
): Promise<void> {
  try {
    await Bun.write(
      startMarkerPath(input, kind),
      JSON.stringify({ command, startTime: Date.now(), toolUseId: dispatchToolUseId(input) })
    )
  } catch {
    // Non-fatal
  }
}

/**
 * Take the start time recorded by this same call. A blocked, failed or backgrounded check never
 * reaches its own finish, so its marker must not be closed by whichever command runs next.
 */
async function consumeStartTime(input: PostToolHookInput, path: string): Promise<number | null> {
  const file = Bun.file(path)
  if (!(await file.exists())) return null

  const marker = startMarkerSchema.safeParse(JSON.parse(await file.text()))
  if (!marker.success) return null
  const { command, startTime, toolUseId } = marker.data
  const finishedId = dispatchToolUseId(input)
  const sameCall =
    toolUseId && finishedId ? toolUseId === finishedId : command === input.tool_input?.command
  if (!sameCall) return null
  await file.delete().catch(() => {})
  return startTime
}

/** Prefer the host's own duration: it excludes permission prompts and hook time. */
function hostDurationMs(input: PostToolHookInput): number | null {
  const value: unknown = Reflect.get(input, "duration_ms")
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

function shellOutcome(input: PostToolHookInput): "passed" | "failed" | "unknown" {
  const response = input.tool_response
  if (!response || typeof response !== "object" || Array.isArray(response)) return "unknown"
  const exitCode = response.exit_code ?? response.exitCode
  if (typeof exitCode !== "number" || !Number.isInteger(exitCode)) return "unknown"
  return exitCode === 0 ? "passed" : "failed"
}

function isForegroundShellTool(input: PostToolHookInput): boolean {
  if (!input.tool_name || !isShellTool(input.tool_name)) return false
  const command = String(input.tool_input?.command ?? "")
  return !isBackgroundCommand(input, command)
}

export async function evaluateCompletedMeasurement(
  input: PostToolHookInput,
  measurement: ExecutionMeasurement
): Promise<SwizHookOutput> {
  if (!isForegroundShellTool(input)) return {}

  try {
    const startTime = await consumeStartTime(input, startMarkerPath(input, measurement.kind))
    if (startTime === null) return {}

    const elapsedMs = hostDurationMs(input) ?? Date.now() - startTime
    const stats = await recordExecutionDuration({
      cwd: input.cwd ?? process.cwd(),
      kind: measurement.kind,
      durationMs: elapsedMs,
      source: "shell-tool",
      outcome: shellOutcome(input),
      matchedCall: true,
    })
    if (stats?.typicalMs == null) return {}
    const typicalSeconds = (stats.typicalMs / 1000).toFixed(2)
    const currentSeconds = (elapsedMs / 1000).toFixed(2)
    const runs = `${stats.sampleCount} recent run${stats.sampleCount === 1 ? "" : "s"}`
    return {
      systemMessage: `${measurement.label} run took ${currentSeconds}s. Typical ${measurement.kind} time: ${typicalSeconds}s (median of ${runs}).`,
    }
  } catch {
    // Non-fatal
    return {}
  }
}
