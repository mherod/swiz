import { resolve } from "node:path"
import {
  type AvailableMemoryReader,
  getAvailableMemoryBytes,
  MemoryProbeError,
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
  readings?: ResourceReadings
}

interface Reading {
  bytes: number | null
  status: "ok" | "low" | "unavailable" | "invalid" | "error" | MemoryProbeError["reason"]
}

/** Per-request evidence only. Never include paths, arguments or exception text. */
export interface ResourceReadings {
  disk: Reading[]
  memory: Reading[]
}

export interface ResourceShortage {
  disk?: { command: string | null; dir: string; free: number | null }
  memory?: { available: number | null }
}

/** A failed or invalid reading cannot establish that the minimum is met. */
async function measure(read: () => Promise<number | null>, minimum: number): Promise<Reading> {
  try {
    const bytes = await read()
    if (bytes === null) return { bytes, status: "unavailable" }
    if (!Number.isSafeInteger(bytes) || bytes < 0) return { bytes: null, status: "invalid" }
    return { bytes, status: bytes < minimum ? "low" : "ok" }
  } catch (error) {
    return { bytes: null, status: error instanceof MemoryProbeError ? error.reason : "error" }
  }
}

async function memorySample(read: AvailableMemoryReader, signal?: AbortSignal): Promise<Reading> {
  const aborted = { bytes: null, status: "aborted" } as const
  if (signal?.aborted) return aborted
  const sample = await measure(() => read(signal), MIN_AVAILABLE_MEMORY_BYTES)
  return signal?.aborted ? aborted : sample
}

/** Retry a failed sample once. Even zero is a valid measurement and is final. */
async function measureMemory(
  read: AvailableMemoryReader,
  signal?: AbortSignal,
  readings?: ResourceReadings
): Promise<number | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const sample = await memorySample(read, signal)
    readings?.memory.push(sample)
    if (sample.bytes !== null || sample.status === "aborted") return sample.bytes
  }
  return null
}

async function firstDiskShortage(
  launches: ShellExecution[],
  cwd: string,
  read: FreeDiskBytesReader,
  readings?: ResourceReadings
): Promise<ResourceShortage["disk"]> {
  const checked = new Set<string>()
  for (const { command, workdir } of launches) {
    for (const dir of commandDirectories(command, resolve(cwd, workdir ?? "."))) {
      if (checked.has(dir)) continue
      checked.add(dir)
      const sample = await measure(() => read(dir), MIN_FREE_DISK_BYTES)
      readings?.disk.push(sample)
      if (sample.status !== "ok") return { command, dir, free: sample.bytes }
    }
  }
  return undefined
}

/** One exemption decision for both resources. RAM is shared by all launches in
 * the request. Each working directory can be on a different filesystem. */
export async function checkLaunchResources(
  executions: ShellExecution[],
  cwd: string,
  probes: ResourceProbes = {}
): Promise<ResourceShortage | null> {
  const launches = executions.filter(({ command }) => !command || !isDiskRecoveryCommand(command))
  if (!launches.length) return null
  const { disk = getFreeDiskBytes, memory = getAvailableMemoryBytes, signal, readings } = probes
  const [target, available] = await Promise.all([
    firstDiskShortage(launches, cwd, disk, readings),
    measureMemory(memory, signal, readings),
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
