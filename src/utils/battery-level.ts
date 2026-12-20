import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { spawnWithTimeout } from "./process-utils.ts"

export const MIN_BATTERY_PERCENT = 10
export type BatteryReader = (signal?: AbortSignal) => Promise<number | null>

function percent(raw: string): number | null {
  return /^\d{1,3}$/.test(raw) && Number(raw) <= 100 ? Number(raw) : null
}

/** Ignore UPS and peripheral readings. The threshold also applies while charging. */
export function parsePmsetBattery(output: string): number | null {
  const line = output.split("\n").find((line) => /^\s*-?InternalBattery-\d+\b/.test(line))
  if (!line || /present:\s*false/i.test(line)) return null
  return percent(/\s(\d+)%;/.exec(line)?.[1] ?? "")
}

async function readAttribute(path: string, name: string): Promise<string> {
  return (
    await Bun.file(join(path, name))
      .text()
      .catch(() => "")
  ).trim()
}

export async function readLinuxBattery(dir = "/sys/class/power_supply"): Promise<number | null> {
  const levels: number[] = []
  for (const entry of await readdir(dir)) {
    const path = join(dir, entry)
    if ((await readAttribute(path, "type")) !== "Battery") continue
    if ((await readAttribute(path, "scope")) === "Device") continue
    if ((await readAttribute(path, "present")) === "0") continue
    const level = percent(await readAttribute(path, "capacity"))
    if (level === null) return null
    levels.push(level)
  }
  // With multiple packs only declare low power if every system pack is low.
  return levels.length ? Math.max(...levels) : null
}

export async function getBatteryLevel(signal?: AbortSignal): Promise<number | null> {
  if (signal?.aborted) return null
  if (process.platform === "linux") return readLinuxBattery().catch(() => null)
  if (process.platform !== "darwin") return null
  const result = await spawnWithTimeout(["/usr/bin/pmset", "-g", "batt"], {
    signal,
    timeoutMs: 500,
    sigkillGraceMs: 100,
  })
  if (result.aborted || result.timedOut || result.exitCode !== 0) return null
  return parsePmsetBattery(result.stdout)
}

/** A missing or invalid measurement must neither block a command nor relax Stop. */
export async function lowBatteryLevel(
  signal?: AbortSignal,
  read: BatteryReader = getBatteryLevel
): Promise<number | null> {
  if (signal?.aborted) return null
  try {
    const level = await read(signal)
    return level !== null && level >= 0 && level < MIN_BATTERY_PERCENT ? level : null
  } catch {
    return null
  }
}
