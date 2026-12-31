import { liveReliefRuntime, type ReliefRuntime, runDiskRelief } from "../../utils/disk-relief.ts"
import { RELIEF_GOAL_BYTES } from "../../utils/disk-relief-run.ts"
import { MIN_FREE_DISK_BYTES, MIN_FREE_DISK_SPACE } from "../../utils/disk-space.ts"
import { liveSweepScope, type SweepScope, sweepTargets } from "../../utils/disk-sweep.ts"
import { formatBytes } from "../../utils/format.ts"

type Write = (chunk: string | Uint8Array) => void

/** Describe the next sweep. This never removes anything. */
export async function describeDiskRelief(scope: SweepScope, free: number | null): Promise<string> {
  const lines: string[] = []
  let total = 0
  for await (const { path, bytes } of sweepTargets(scope)) {
    lines.push(`  ${formatBytes(bytes).padStart(8)}  ${path}`)
    total += bytes
  }
  const goal = formatBytes(RELIEF_GOAL_BYTES)
  const found = lines.length > 0
  const summary = found ? [`Up to ${formatBytes(total)} in total. Nothing was removed.`] : []
  if (free !== null && free < RELIEF_GOAL_BYTES) {
    if (found) summary.push("To remove them now, run: swiz doctor disk --fix")
    // Mole chooses its own files, so an empty list does not mean `--fix` removes nothing.
    summary.push(
      `If less than ${goal} is still free, --fix also runs \`mo clean\` when Mole is installed. That can remove more than this list shows.`
    )
  }
  return [
    `Free now: ${free === null ? "unknown" : formatBytes(free)}`,
    found
      ? `When a command is blocked below ${MIN_FREE_DISK_SPACE}, Swiz removes these in order and stops at ${goal} free:`
      : "Swiz found no old temp files or caches to remove.",
    ...lines,
    ...summary,
  ].join("\n")
}

/** `swiz doctor disk` previews the automatic cleanup, and `--fix` runs it. */
export async function runDiskDoctor(
  args: string[],
  write: Write,
  given?: ReliefRuntime
): Promise<void> {
  // A mistyped preview flag must not start a permanent removal.
  if (args.length > 1 || (args.length === 1 && args[0] !== "--fix")) {
    throw new Error("Usage: swiz doctor disk [--fix]")
  }
  const runtime = given ?? (await liveReliefRuntime())
  if (!runtime) {
    throw new Error("Automatic disk relief runs only on macOS, in your own home folder.")
  }
  const free = await runtime.freeBytes()
  if (!args.length) {
    const scope = await liveSweepScope(process.cwd())
    return write(`${await describeDiskRelief(scope, free)}\n`)
  }
  if (free === null) throw new Error("Free space could not be read, so nothing was removed.")
  if (free >= RELIEF_GOAL_BYTES) {
    // Starting a run that has nothing to do would hold off the automatic one for 30 minutes.
    const goal = formatBytes(RELIEF_GOAL_BYTES)
    return write(`Removed nothing. ${formatBytes(free)} is free, and cleanup stops at ${goal}.\n`)
  }
  // Measuring the folders can take a minute, and prints nothing until it finishes.
  write("Looking for old temp files and caches to remove. This can take a few minutes.\n")
  await runDiskRelief(runtime, process.cwd(), write)
}

/** `doctor --fix` writes backups as it repairs things, so make room for them first. */
export async function fixLowDisk(write: Write, given?: ReliefRuntime): Promise<void> {
  const runtime = given ?? (await liveReliefRuntime())
  if (!runtime) return
  const free = await runtime.freeBytes()
  if (free === null || free >= MIN_FREE_DISK_BYTES) return
  write(`\n  Only ${formatBytes(free)} free. Removing old temp files and caches first.\n\n`)
  await runDiskRelief(runtime, process.cwd(), write).catch((error) =>
    write(`  Could not free disk space: ${error}\n`)
  )
}
