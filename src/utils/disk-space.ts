import { statfs } from "node:fs/promises"
import { dirname, resolve } from "node:path"

/** The shell hook and standalone preflight must agree on the same filesystem minimum. */
const MIN_FREE_DISK_GIB = 5
const BYTES_PER_MIB = 1024 ** 2
const BYTES_PER_GIB = 1024 ** 3

export const MIN_FREE_DISK_BYTES = MIN_FREE_DISK_GIB * BYTES_PER_GIB
export const MIN_FREE_DISK_SPACE = `${MIN_FREE_DISK_GIB} GiB`
export const MIN_FREE_DISK_LABEL = `${MIN_FREE_DISK_SPACE} (${MIN_FREE_DISK_BYTES / BYTES_PER_MIB} MiB)`

export function formatFreeSpace(bytes: number): string {
  const mib = Math.floor(bytes / BYTES_PER_MIB)
  // Never round a value below the threshold up to the required amount.
  const gib = Math.floor((bytes / BYTES_PER_GIB) * 100) / 100
  return `${mib} MiB (${gib.toFixed(2)} GiB)`
}

export type FreeDiskBytesReader = (dir: string) => Promise<number | null>

/** A future output directory inherits its closest existing parent's filesystem. */
export async function getFreeDiskBytes(dir: string): Promise<number | null> {
  let target = resolve(dir)
  for (;;) {
    try {
      const stats = await statfs(target)
      const available = Number(stats.bavail) * Number(stats.bsize)
      return Number.isFinite(available) && available >= 0 ? available : null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null
      const parent = dirname(target)
      if (parent === target) return null
      target = parent
    }
  }
}
