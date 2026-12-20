#!/usr/bin/env bun
import { recordDiskDecision } from "../src/dispatch/disk-decision.ts"
import { EMPTY_TRASH_ADVICE } from "../src/utils/disk-recovery.ts"
import { formatFreeSpace, MIN_FREE_DISK_LABEL } from "../src/utils/disk-space.ts"
import {
  checkLaunchResources,
  memoryShortageMessage,
  type ResourceReadings,
} from "../src/utils/launch-resources.ts"

// Lefthook invokes this only for guarded work. Never infer an inspection exemption.
const readings: ResourceReadings = { disk: [], memory: [] }
const shortage = await checkLaunchResources([{ command: null }], process.cwd(), { readings })
await recordDiskDecision("lefthook", shortage ? "deny" : "pass", {}, readings)
if (shortage) {
  if (shortage.memory) console.error(memoryShortageMessage(shortage.memory.available))
  if (shortage.disk) {
    const { free } = shortage.disk
    console.error(
      free === null
        ? `Swiz could not verify the ${MIN_FREE_DISK_LABEL} disk minimum. Check with df -h.`
        : `Only ${formatFreeSpace(free)} is free. At least ${MIN_FREE_DISK_LABEL} is required. Check with df -h.`
    )
    if (free !== null && EMPTY_TRASH_ADVICE) console.error(EMPTY_TRASH_ADVICE)
  }
  process.exitCode = 1
}
