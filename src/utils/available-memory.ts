import { freemem, totalmem } from "node:os"
import { spawnWithTimeout } from "./process-utils.ts"

export const MIN_AVAILABLE_MEMORY_BYTES = 2 * 1024 ** 3
export const MIN_AVAILABLE_MEMORY_LABEL = `${MIN_AVAILABLE_MEMORY_BYTES / 1024 ** 3} GiB`

export type AvailableMemoryReader = (signal?: AbortSignal) => Promise<number | null>

/** Only these fixed codes may leave the probe. Never log process output. */
export class MemoryProbeError extends Error {
  constructor(readonly reason: "timeout" | "aborted" | "exit" | "invalid") {
    super(reason)
  }
}

function validBytes(bytes: number): number | null {
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null
}

/** Linux estimates reclaimable RAM directly. MemFree alone excludes the page cache. */
export function parseMemAvailable(text: string, headroom = Infinity): number | null {
  const match = /^MemAvailable:[ \t]+(\d+)[ \t]+kB[ \t]*$/m.exec(text)
  const available = validBytes(Number(match?.[1]) * 1024)
  return available === null ? null : validBytes(Math.min(available, headroom))
}

/** Use the page size reported by this Mac. Inactive pages can also be anonymous,
 * and speculative pages overlap the file cache, so don't add either separately. */
export function parseVmStatAvailable(text: string): number | null {
  const size = Number(/page size of (\d+) bytes/.exec(text)?.[1])
  if (!Number.isSafeInteger(size) || size <= 0) return null
  const free = Number(/^Pages free:[ \t]+(\d+)\.?[ \t]*$/m.exec(text)?.[1])
  const files = Number(/^File-backed pages:[ \t]+(\d+)\.?[ \t]*$/m.exec(text)?.[1])
  return validBytes((free + files) * size)
}

async function linuxAvailable(): Promise<number | null> {
  const meminfo = await Bun.file("/proc/meminfo").text()
  // A container can have less headroom than the host reported by /proc.
  const limit = process.constrainedMemory()
  if (limit > 0 && limit < totalmem()) {
    return parseMemAvailable(meminfo, Math.min(limit, process.availableMemory()))
  }
  return parseMemAvailable(meminfo)
}

/** A healthy Mac needs no subprocess. When free pages alone aren't enough,
 * include reclaimable file-backed pages before refusing a launch. */
export async function getAvailableMemoryBytes(signal?: AbortSignal): Promise<number | null> {
  if (signal?.aborted) return null
  if (process.platform === "linux") return linuxAvailable()
  const free = validBytes(freemem())
  if (process.platform !== "darwin" || (free !== null && free >= MIN_AVAILABLE_MEMORY_BYTES))
    return free
  return await readVmStat(signal)
}

async function readVmStat(signal?: AbortSignal): Promise<number> {
  const result = await spawnWithTimeout(["/usr/bin/vm_stat"], {
    signal,
    timeoutMs: 500,
    sigkillGraceMs: 100,
  })
  if (result.aborted) throw new MemoryProbeError("aborted")
  if (result.timedOut) throw new MemoryProbeError("timeout")
  if (result.exitCode !== 0) throw new MemoryProbeError("exit")
  const available = parseVmStatAvailable(result.stdout)
  if (available === null) throw new MemoryProbeError("invalid")
  return available
}
