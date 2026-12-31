/**
 * The background half of automatic disk relief. `disk-relief.ts` starts it detached with
 * the blocked project as its only argument, and its output becomes the relief log.
 */
import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { getFreeDiskBytes, MIN_FREE_DISK_BYTES } from "./disk-space.ts"
import { discard, erase, liveSweepScope, type SweepScope, sweepTargets } from "./disk-sweep.ts"
import { formatBytes } from "./format.ts"
import { spawnWithTimeout } from "./process-utils.ts"

/** Stop here. Reaching only the minimum would let the next build use it up again. */
export const RELIEF_GOAL_BYTES = 2 * MIN_FREE_DISK_BYTES

/** Homebrew's own links. A project's PATH could offer an unrelated `mo`. */
const MOLE_PATHS = ["/opt/homebrew/bin/mo", "/usr/local/bin/mo"]
const MOLE_BANNER = /^Mole version \d+\.\d+/m
const VERSION_TIMEOUT_MS = 2_000
const ID_TIMEOUT_MS = 1_000

/**
 * An unattended clean must keep everything the user cannot regenerate. Plain
 * `mo clean` empties Trash, deletes unavailable simulators and can remove a Claude
 * VM bundle. Each entry turns one of those off and names the Mole source that
 * implements it, so a release that drops a switch stops automatic cleanup.
 */
const SAFEGUARDS = [
  {
    source: "user.sh",
    marker: "MOLE_SKIP_TRASH_CLEANUP",
    env: { MOLE_SKIP_TRASH_CLEANUP: "1" },
  },
  {
    source: "apps.sh",
    marker: "MOLE_CLAUDE_VM_ORPHAN_AGE_DAYS",
    env: { MOLE_CLAUDE_VM_ORPHAN_AGE_DAYS: "36500" },
  },
  // Mole leaves simulators alone when an explicit developer directory has no simctl.
  { source: "dev.sh", marker: "explicit-invalid", env: { DEVELOPER_DIR: "/var/empty" } },
]

export interface RunRuntime {
  home: string
  molePaths: string[]
  freeBytes: () => Promise<number | null>
  scope: SweepScope
  log: (line: string) => void
}

/**
 * Tests and sandboxes redirect HOME. They must never clean the real machine. Bun's
 * `userInfo()` repeats HOME, so compare it with the home in the account record.
 */
export async function liveHome(): Promise<string | null> {
  if (process.platform !== "darwin" || process.env.NODE_ENV === "test") return null
  const { stdout } = await spawnWithTimeout(["/usr/bin/id", "-P"], { timeoutMs: ID_TIMEOUT_MS })
  const home = homedir()
  // The record ends with the home folder and then the shell.
  return stdout.trim().split(":").at(-2) === home ? home : null
}

async function hasSafeguards(binary: string): Promise<boolean> {
  const root = await realpath(binary).then(dirname)
  const sources = await Promise.all(
    SAFEGUARDS.map(({ source }) => Bun.file(join(root, "lib/clean", source)).text())
  )
  return SAFEGUARDS.every(({ marker }, i) => sources[i]!.includes(marker))
}

/** Read the installed source before running it, then confirm what it calls itself. */
async function isGenuineMole(binary: string): Promise<boolean> {
  if (!(await hasSafeguards(binary).catch(() => false))) return false
  const version = await spawnWithTimeout([binary, "--version"], { timeoutMs: VERSION_TIMEOUT_MS })
  return version.exitCode === 0 && MOLE_BANNER.test(version.stdout)
}

async function findMole(paths: string[]): Promise<string | null> {
  for (const path of paths) if (await isGenuineMole(path)) return path
  return null
}

function cleanEnv(home: string, binary: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home }
  // Either of these would turn the clean into a preview that frees nothing.
  delete env.MOLE_DRY_RUN
  delete env.MOLE_TEST_MODE
  // The launchd daemon has a minimal PATH without the package managers Mole calls.
  env.PATH = [process.env.PATH, dirname(binary), "/usr/bin:/bin:/usr/sbin:/sbin"].join(":")
  return Object.assign(env, ...SAFEGUARDS.map((safeguard) => safeguard.env))
}

async function runMole(home: string, paths: string[], log: RunRuntime["log"]): Promise<void> {
  const binary = await findMole(paths)
  if (!binary) return log("Skipped `mo clean`. No supported Mole install was found.")
  log("Running `mo clean`.")
  const proc = Bun.spawn([binary, "clean"], {
    cwd: home,
    env: cleanEnv(home, binary),
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  })
  await proc.exited
}

async function sweep(runtime: RunRuntime, done: () => Promise<boolean>): Promise<void> {
  const holding = join(runtime.home, ".swiz/disk-relief-discard")
  // One stubborn file must not stop every later run.
  await erase(holding).catch((error) =>
    runtime.log(`Could not finish an earlier removal: ${error}`)
  )
  for await (const { path, bytes } of sweepTargets(runtime.scope)) {
    try {
      await discard(path, holding)
      runtime.log(`Removed ${formatBytes(bytes)} from ${path}`)
    } catch (error) {
      runtime.log(`Could not remove ${path}: ${error}`)
    }
    if (await done()) return
  }
}

/** Remove what can be recreated, then let Mole clear system caches if that fell short. */
export async function relieveDisk(runtime: RunRuntime): Promise<void> {
  const done = async () => {
    const free = await runtime.freeBytes()
    // An unreadable volume gives no reason to remove anything.
    return free === null || free >= RELIEF_GOAL_BYTES
  }
  if (await done()) return
  await sweep(runtime, done).catch((error) => runtime.log(`The sweep stopped early: ${error}`))
  if (!(await done())) await runMole(runtime.home, runtime.molePaths, runtime.log)
  const free = await runtime.freeBytes()
  if (free !== null) runtime.log(`Finished with ${formatBytes(free)} free.`)
}

async function main(): Promise<void> {
  const home = await liveHome()
  if (!home) return
  await relieveDisk({
    home,
    molePaths: MOLE_PATHS,
    freeBytes: () => getFreeDiskBytes(home),
    scope: await liveSweepScope(process.argv[2] || null),
    log: (line) => process.stdout.write(`${line}\n`),
  })
}

if (import.meta.main) void main()
