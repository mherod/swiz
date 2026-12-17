import { resolve } from "node:path"
import {
  type AvailableMemoryReader,
  getAvailableMemoryBytes,
  MIN_AVAILABLE_MEMORY_BYTES,
  MIN_AVAILABLE_MEMORY_LABEL,
} from "./available-memory.ts"
import { commandDirectories, isDiskRecoveryCommand } from "./disk-recovery.ts"
import {
  type FreeDiskBytesReader,
  formatFreeSpace,
  getFreeDiskBytes,
  MIN_FREE_DISK_BYTES,
  MIN_FREE_DISK_SPACE,
} from "./disk-space.ts"
import type { ShellExecution } from "./shell-execution.ts"

export interface ResourceProbes {
  disk?: FreeDiskBytesReader
  memory?: AvailableMemoryReader
  signal?: AbortSignal
}

export interface ResourceShortage {
  disk?: { command: string | null; dir: string; free: number | null }
  memory?: { available: number | null }
}

/** A failed or invalid reading cannot establish that the minimum is met. */
async function measure(read: () => Promise<number | null>): Promise<number | null> {
  try {
    const bytes = await read()
    return bytes !== null && Number.isFinite(bytes) && bytes >= 0 ? bytes : null
  } catch {
    return null
  }
}

async function firstDiskShortage(
  launches: ShellExecution[],
  cwd: string,
  read: FreeDiskBytesReader
): Promise<ResourceShortage["disk"]> {
  const checked = new Set<string>()
  for (const { command, workdir } of launches) {
    for (const dir of commandDirectories(command, resolve(cwd, workdir ?? "."))) {
      if (checked.has(dir)) continue
      checked.add(dir)
      const free = await measure(() => read(dir))
      if (free === null || free < MIN_FREE_DISK_BYTES) return { command, dir, free }
    }
  }
  return undefined
}

/** One exemption decision for both resources. RAM is shared by all launches in
 * the request. Each working directory can be on a different filesystem. */
export async function checkLaunchResources(
  executions: ShellExecution[],
  cwd: string,
  { disk = getFreeDiskBytes, memory = getAvailableMemoryBytes, signal }: ResourceProbes = {}
): Promise<ResourceShortage | null> {
  const launches = executions.filter(({ command }) => !command || !isDiskRecoveryCommand(command))
  if (!launches.length) return null
  const [target, available] = await Promise.all([
    firstDiskShortage(launches, cwd, disk),
    measure(() => memory(signal)),
  ])
  const lowMemory = available === null || available < MIN_AVAILABLE_MEMORY_BYTES
  if (!target && !lowMemory) return null
  return {
    ...(target && { disk: target }),
    ...(lowMemory && { memory: { available } }),
  }
}

export const RESOURCE_CHECK_FAILED =
  `Swiz could not verify the minimums of ${MIN_FREE_DISK_SPACE} free disk space and ` +
  `${MIN_AVAILABLE_MEMORY_LABEL} available RAM. Check system resources before retrying.`

export function memoryShortageMessage(available: number | null): string {
  const reason =
    available === null
      ? `Swiz could not verify the minimum of ${MIN_AVAILABLE_MEMORY_LABEL} available RAM.`
      : `Low memory. Only ${formatFreeSpace(available)} of RAM is available. The minimum is ${MIN_AVAILABLE_MEMORY_LABEL}.`
  const inspect = process.platform === "darwin" ? "vm_stat" : "free -h"
  return `${reason} Check memory with \`${inspect}\` and \`ps -axo pid,rss,comm\`. Wait for work to finish or close unused applications before retrying.`
}
