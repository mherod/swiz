#!/usr/bin/env bun
import { formatFreeSpace, MIN_FREE_DISK_LABEL } from "../src/utils/disk-space.ts"
import { checkLaunchResources, memoryShortageMessage } from "../src/utils/launch-resources.ts"

// Lefthook invokes this only for guarded work. Never infer an inspection exemption.
const shortage = await checkLaunchResources([{ command: null }], process.cwd())
if (shortage) {
  if (shortage.memory) console.error(memoryShortageMessage(shortage.memory.available))
  if (shortage.disk) {
    const { free } = shortage.disk
    console.error(
      free === null
        ? `Swiz could not verify the ${MIN_FREE_DISK_LABEL} disk minimum. Check with df -h.`
        : `Only ${formatFreeSpace(free)} is free. At least ${MIN_FREE_DISK_LABEL} is required.`
    )
  }
  process.exitCode = 1
}
