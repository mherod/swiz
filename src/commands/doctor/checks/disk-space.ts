import { homedir } from "node:os"
import {
  getFreeDiskBytes,
  MIN_FREE_DISK_BYTES,
  MIN_FREE_DISK_SPACE,
} from "../../../utils/disk-space.ts"
import { formatBytes } from "../../../utils/format.ts"
import type { CheckResult, DiagnosticCheck } from "../types.ts"

export function describeFreeSpace(
  free: number | null,
  platform: NodeJS.Platform = process.platform
): CheckResult {
  const name = "Disk space"
  if (free === null) return { name, status: "warn", detail: "could not read free space" }
  const detail = `${formatBytes(free)} free`
  if (free >= MIN_FREE_DISK_BYTES) return { name, status: "pass", detail }
  const remedy = platform === "darwin" ? " — run: swiz doctor disk --fix" : ""
  return {
    name,
    status: "warn",
    detail: `${detail}, but builds and tests need ${MIN_FREE_DISK_SPACE}${remedy}`,
  }
}

export const diskSpaceCheck: DiagnosticCheck = {
  name: "disk-space",
  run: async () => describeFreeSpace(await getFreeDiskBytes(homedir())),
}
