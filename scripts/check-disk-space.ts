#!/usr/bin/env bun
import {
  formatFreeSpace,
  MIN_FREE_DISK_BYTES,
  MIN_FREE_DISK_LABEL,
} from "../src/utils/disk-space.ts"

const proc = Bun.spawnSync(["df", "-k", "."], { stdout: "pipe", stderr: "pipe" })
const output = new TextDecoder().decode(proc.stdout).trim()
const line = output.split("\n")[1]?.split(/\s+/)
const availableBytes = Number(line?.[3]) * 1024

if (!Number.isFinite(availableBytes)) {
  console.error("disk-space check: could not parse df output")
  process.exit(1)
}

if (availableBytes < MIN_FREE_DISK_BYTES) {
  console.error(
    `Only ${formatFreeSpace(availableBytes)} is free. At least ${MIN_FREE_DISK_LABEL} is required.`
  )
  process.exit(1)
}
