import { liveHome, RELIEF_GOAL_BYTES } from "../../utils/disk-relief-run.ts"
import { getFreeDiskBytes, MIN_FREE_DISK_SPACE } from "../../utils/disk-space.ts"
import { liveSweepScope, type SweepScope, sweepTargets } from "../../utils/disk-sweep.ts"
import { formatBytes } from "../../utils/format.ts"

/** Describe the next sweep. This never removes anything. */
export async function describeDiskRelief(scope: SweepScope, free: number | null): Promise<string> {
  const lines: string[] = []
  let total = 0
  for await (const { path, bytes } of sweepTargets(scope)) {
    lines.push(`  ${formatBytes(bytes).padStart(8)}  ${path}`)
    total += bytes
  }
  return [
    `Free now: ${free === null ? "unknown" : formatBytes(free)}`,
    lines.length
      ? `When a command is blocked below ${MIN_FREE_DISK_SPACE}, Swiz removes these in order and stops at ${formatBytes(RELIEF_GOAL_BYTES)} free:`
      : "Swiz found nothing it can safely remove.",
    ...lines,
    ...(lines.length ? [`Up to ${formatBytes(total)} in total. Nothing was removed.`] : []),
  ].join("\n")
}

export async function previewDiskRelief(): Promise<string> {
  const home = await liveHome()
  if (!home) throw new Error("Automatic disk relief runs only on macOS, in your own home folder.")
  const scope = await liveSweepScope(process.cwd())
  return describeDiskRelief(scope, await getFreeDiskBytes(home))
}
