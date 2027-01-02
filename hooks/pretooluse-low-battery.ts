#!/usr/bin/env bun

import type { SwizHookOutput, SwizToolHook } from "../src/SwizHook.ts"
import type { ToolHookInput } from "../src/schemas.ts"
import {
  type BatteryReader,
  lowBatteryLevel,
  MIN_BATTERY_PERCENT,
} from "../src/utils/battery-level.ts"
import { shellExecutions } from "../src/utils/shell-execution.ts"
import { type DiskHeavyCategory, findDiskHeavyCommand } from "./pretooluse-low-disk-space.ts"

function needsBattery(category: DiskHeavyCategory): boolean {
  return category === "build" || category === "lint" || category === "typecheck"
}

export async function evaluateLowBattery(
  input: ToolHookInput,
  read?: BatteryReader,
  signal?: AbortSignal
): Promise<SwizHookOutput> {
  for (const { command } of shellExecutions(input)) {
    if (!command) continue
    const match = findDiskHeavyCommand(command, 0, needsBattery)
    if (!match) continue
    const level = await lowBatteryLevel(signal, read)
    if (level === null) return {}
    const { preToolUseDenyWithSystemMessage } = await import("../src/SwizHook.ts")
    const message = `Low battery (${level}%). Blocked ${match.category} until the battery reaches ${MIN_BATTERY_PERCENT}%.`
    return preToolUseDenyWithSystemMessage(
      `${message} Stop now and let the user connect power. Do not retry automatically.`,
      message,
      { requiresUserAction: true }
    )
  }
  return {}
}

const pretooluseLowBattery: SwizToolHook = {
  name: "pretooluse-low-battery",
  event: "preToolUse",
  matcher: "Bash|exec|functions.exec",
  timeout: 2,
  run(input, context) {
    return evaluateLowBattery(input, undefined, context?.signal)
  },
}

export default pretooluseLowBattery

if (import.meta.main) {
  const { runSwizHookAsMain } = await import("../src/SwizHook.ts")
  await runSwizHookAsMain(pretooluseLowBattery)
}
