import type { StopHookInput } from "./schemas.ts"
import type { EffectiveSwizSettings } from "./settings.ts"
import { hasRunningBackgroundTask, sessionMustFinishDelivery } from "./stop-delivery.ts"
import { getEffectiveSwizSettingsForToolHook } from "./utils/hook-effective-settings.ts"
import { readMacOSIdleSeconds } from "./utils/macos-idle.ts"

export type StopContinuationMode = "all" | "delivery" | "commit"
export type IdleSecondsProvider = () => Promise<number | null>

/** Resolve once per stop event; never change persisted auto-continue settings. */
export async function resolveStopContinuationMode(
  settings: Pick<EffectiveSwizSettings, "autoContinue" | "idleDeliveryMinutes">,
  readIdleSeconds: IdleSecondsProvider = readMacOSIdleSeconds
): Promise<StopContinuationMode> {
  if (settings.autoContinue !== false) return "all"
  const minutes = settings.idleDeliveryMinutes
  if (!Number.isFinite(minutes) || minutes <= 0) return "commit"
  try {
    const seconds = await readIdleSeconds()
    return seconds !== null && Number.isFinite(seconds) && seconds >= minutes * 60
      ? "delivery"
      : "commit"
  } catch {
    return "commit"
  }
}

/**
 * Auto-continue off means "do not start new work", not "abandon this session's own commit".
 * A running background task lifts the delivery checks, since it wakes the agent when it finishes.
 * With push-gate on, the user approves each push, so an unpushed commit is not the agent's to finish.
 */
export async function resolveSessionStopMode(
  settings: Pick<EffectiveSwizSettings, "autoContinue" | "idleDeliveryMinutes" | "pushGate">,
  input: StopHookInput,
  readIdleSeconds?: IdleSecondsProvider
): Promise<StopContinuationMode> {
  const mode = await resolveStopContinuationMode(settings, readIdleSeconds)
  if (mode === "all") return mode
  if (hasRunningBackgroundTask(input)) return "commit"
  if (mode === "delivery" || settings.pushGate) return mode
  return (await sessionMustFinishDelivery(input)) ? "delivery" : "commit"
}

/** Inline and worker hooks share the dispatcher's sample; standalone hooks sample locally. */
export async function stopContinuationModeForHook(
  input: StopHookInput
): Promise<StopContinuationMode> {
  const mode = input._stopContinuationMode
  if (mode === "all" || mode === "delivery" || mode === "commit") return mode
  const settings = await getEffectiveSwizSettingsForToolHook({
    cwd: input.cwd ?? process.cwd(),
    session_id: input.session_id,
    payload: input,
  })
  return await resolveSessionStopMode(settings, input)
}
