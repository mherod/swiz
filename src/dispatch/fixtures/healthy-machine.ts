/**
 * Preload for a dispatch child process whose test is not about system resources. The real guards
 * still run, but they read enough memory, disk space and battery instead of this computer's levels.
 */
import { spyOn } from "bun:test"
import * as memory from "../../utils/available-memory.ts"
import * as battery from "../../utils/battery-level.ts"
import * as disk from "../../utils/disk-space.ts"

spyOn(memory, "getAvailableMemoryBytes").mockResolvedValue(memory.MIN_AVAILABLE_MEMORY_BYTES)
spyOn(disk, "getFreeDiskBytes").mockResolvedValue(disk.MIN_FREE_DISK_BYTES)
spyOn(battery, "getBatteryLevel").mockResolvedValue(100)
