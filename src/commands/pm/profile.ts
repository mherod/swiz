import { pmRuntime } from "./runtime.ts"

/** Opt-in phase timings stay in the daemon and never change operation outcomes. */
export async function profile<T>(name: string, action: () => T | Promise<T>): Promise<T> {
  if (pmRuntime().env.SWIZ_PM_PROFILE !== "1") return action()
  const started = performance.now()
  try {
    return await action()
  } finally {
    await pmRuntime()
      .stderr(`swiz pm timing: ${name} ${Math.round(performance.now() - started)}ms\n`)
      .catch(() => {})
  }
}
