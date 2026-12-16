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
