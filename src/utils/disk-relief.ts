import { mkdir, open, realpath } from "node:fs/promises"
import { homedir, userInfo } from "node:os"
import { dirname, join } from "node:path"
import type { SwizHookOutput } from "../SwizHook.ts"
import { getFreeDiskBytes, MIN_FREE_DISK_BYTES } from "./disk-space.ts"
import { pidAlive, withFileLock } from "./file-lock.ts"
import type { ResourceReadings } from "./launch-resources.ts"
import { spawnWithTimeout } from "./process-utils.ts"

/** Homebrew's own links. A project's PATH could offer an unrelated `mo`. */
const MOLE_PATHS = ["/opt/homebrew/bin/mo", "/usr/local/bin/mo"]
const MOLE_BANNER = /^Mole version \d+\.\d+/m
const VERSION_TIMEOUT_MS = 2_000
const LOCK_TIMEOUT_MS = 1_000
const MINUTE_MS = 60_000
/** A clean takes about two minutes. Past this age a live pid is probably reused. */
const MAX_RUN_MS = 20 * MINUTE_MS
const COOLDOWN_MS = 30 * MINUTE_MS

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

export interface ReliefRuntime {
  home: string
  molePaths: string[]
  freeBytes: () => Promise<number | null>
  now: () => number
}

interface ReliefState {
  pid: number
  startedAt: number
}

/** Tests and sandboxes redirect HOME. They must never clean the real machine. */
function liveRuntime(): ReliefRuntime | null {
  const home = homedir()
  if (process.platform !== "darwin" || process.env.NODE_ENV === "test") return null
  if (home !== userInfo().homedir) return null
  return { home, molePaths: MOLE_PATHS, freeBytes: () => getFreeDiskBytes(home), now: Date.now }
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

/** Detached because a clean outlives both the hook timeout and a daemon restart. */
async function launchClean(binary: string, home: string, logPath: string): Promise<number> {
  const log = await open(logPath, "w")
  try {
    const proc = Bun.spawn([binary, "clean"], {
      cwd: home,
      env: cleanEnv(home, binary),
      detached: true,
      stdin: "ignore",
      stdout: log.fd,
      stderr: log.fd,
    })
    proc.unref()
    return proc.pid
  } finally {
    await log.close()
  }
}

async function readState(path: string): Promise<ReliefState | null> {
  const state = await Bun.file(path)
    .json()
    .catch(() => null)
  return Number.isInteger(state?.pid) && Number.isFinite(state?.startedAt) ? state : null
}

const RETRY = "Run `sleep 25`, check `df -h`, then retry. Do not start another cleanup."

function describePrevious(state: ReliefState | null, now: number): string | null {
  if (!state) return null
  const age = now - state.startedAt
  if (age < 0 || age >= COOLDOWN_MS) return null
  const minutes = `${Math.floor(age / MINUTE_MS)} min ago`
  if (age < MAX_RUN_MS && pidAlive(state.pid)) {
    return `**Swiz is already freeing space with \`mo clean\` (started ${minutes}).** ${RETRY}`
  }
  return `Swiz ran \`mo clean\` automatically ${minutes} and space is still low. Its output is in \`~/.swiz/disk-relief.log\`. Free more space with the steps below.`
}

async function claimAndLaunch(runtime: ReliefRuntime, dir: string): Promise<string | null> {
  const statePath = join(dir, "disk-relief.json")
  const startedAt = runtime.now()
  const previous = describePrevious(await readState(statePath), startedAt)
  if (previous) return previous
  const binary = await findMole(runtime.molePaths)
  if (!binary) return null
  // Record the attempt first. If the disk is too full to write this, a launch that
  // left no record would be repeated by every blocked command.
  await Bun.write(statePath, JSON.stringify({ pid: process.pid, startedAt }))
  const pid = await launchClean(binary, runtime.home, join(dir, "disk-relief.log"))
  await Bun.write(statePath, JSON.stringify({ pid, startedAt }))
  return `**Swiz started \`mo clean\` in the background to free disk space.** It usually takes a few minutes. ${RETRY}`
}

/**
 * Start one machine-wide cleanup and say what the blocked agent should do next.
 * Returns null when cleanup cannot help or cannot be done safely.
 */
export async function startDiskRelief(
  runtime: ReliefRuntime | null = liveRuntime()
): Promise<string | null> {
  if (!runtime) return null
  // Mole cleans the home volume. A shortage elsewhere needs a different remedy.
  const free = await runtime.freeBytes()
  if (free === null || free >= MIN_FREE_DISK_BYTES) return null
  // The daemon and the CLI have different temp directories, so share state in home.
  const dir = join(runtime.home, ".swiz")
  await mkdir(dir, { recursive: true })
  return withFileLock(
    join(dir, "disk-relief.lock"),
    () => claimAndLaunch(runtime, dir),
    LOCK_TIMEOUT_MS
  )
}

/** Put the automatic cleanup first in a low disk denial. The launch stays blocked. */
export async function withDiskRelief(
  output: SwizHookOutput,
  readings: ResourceReadings,
  runtime?: ReliefRuntime | null
): Promise<SwizHookOutput> {
  const specific = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined
  if (specific?.permissionDecision !== "deny") return output
  if (readings.disk.at(-1)?.status !== "low") return output
  const note = await startDiskRelief(runtime).catch(() => null)
  if (!note) return output
  const permissionDecisionReason = `${note}\n\n${specific.permissionDecisionReason ?? ""}`
  return { ...output, hookSpecificOutput: { ...specific, permissionDecisionReason } }
}
