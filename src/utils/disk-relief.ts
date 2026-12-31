import { mkdir, open } from "node:fs/promises"
import { join } from "node:path"
import type { SwizHookOutput } from "../SwizHook.ts"
import { liveHome } from "./disk-relief-run.ts"
import { getFreeDiskBytes, MIN_FREE_DISK_BYTES } from "./disk-space.ts"
import { pidAlive, withFileLock } from "./file-lock.ts"
import type { ResourceReadings } from "./launch-resources.ts"

const LOCK_TIMEOUT_MS = 1_000
const MINUTE_MS = 60_000
/** Relief takes a few minutes. Past this age a live pid is probably reused. */
const MAX_RUN_MS = 20 * MINUTE_MS
const COOLDOWN_MS = 30 * MINUTE_MS

export interface ReliefRuntime {
  home: string
  /** Receives the blocked project as its last argument. */
  command: string[]
  freeBytes: () => Promise<number | null>
  now: () => number
}

interface ReliefState {
  pid: number
  startedAt: number
}

async function liveRuntime(): Promise<ReliefRuntime | null> {
  const home = await liveHome()
  if (!home) return null
  return {
    home,
    command: [process.execPath, join(import.meta.dir, "disk-relief-run.ts")],
    freeBytes: () => getFreeDiskBytes(home),
    now: Date.now,
  }
}

/** Detached because relief outlives both the hook timeout and a daemon restart. */
async function launch(command: string[], logPath: string): Promise<number> {
  const log = await open(logPath, "w")
  try {
    const proc = Bun.spawn(command, {
      cwd: import.meta.dir,
      env: process.env,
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
    return `**Swiz is already freeing disk space (started ${minutes}).** ${RETRY}`
  }
  return `Swiz removed what it safely could ${minutes} and space is still low. \`~/.swiz/disk-relief.log\` lists what it did. Free more space with the steps below.`
}

async function claimAndLaunch(runtime: ReliefRuntime, dir: string, cwd: string): Promise<string> {
  const statePath = join(dir, "disk-relief.json")
  const startedAt = runtime.now()
  const previous = describePrevious(await readState(statePath), startedAt)
  if (previous) return previous
  // Record the attempt first. If the disk is too full to write this, a launch that
  // left no record would be repeated by every blocked command.
  await Bun.write(statePath, JSON.stringify({ pid: process.pid, startedAt }))
  const pid = await launch([...runtime.command, cwd], join(dir, "disk-relief.log"))
  await Bun.write(statePath, JSON.stringify({ pid, startedAt }))
  return `**Swiz started freeing disk space in the background.** It usually takes a few minutes. ${RETRY}`
}

/**
 * Start one machine-wide cleanup and say what the blocked agent should do next.
 * Returns null when cleanup cannot help or cannot be done safely.
 */
export async function startDiskRelief(
  cwd = "",
  given?: ReliefRuntime | null
): Promise<string | null> {
  const runtime = given === undefined ? await liveRuntime() : given
  if (!runtime) return null
  // Relief covers the home volume. A shortage elsewhere needs a different remedy.
  const free = await runtime.freeBytes()
  if (free === null || free >= MIN_FREE_DISK_BYTES) return null
  // The daemon and the CLI have different temp directories, so share state in home.
  const dir = join(runtime.home, ".swiz")
  await mkdir(dir, { recursive: true })
  return withFileLock(
    join(dir, "disk-relief.lock"),
    () => claimAndLaunch(runtime, dir, cwd),
    LOCK_TIMEOUT_MS
  )
}

/** Put the automatic cleanup first in a low disk denial. The launch stays blocked. */
export async function withDiskRelief(
  output: SwizHookOutput,
  readings: ResourceReadings,
  cwd?: string,
  runtime?: ReliefRuntime | null
): Promise<SwizHookOutput> {
  const specific = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined
  if (specific?.permissionDecision !== "deny") return output
  if (readings.disk.at(-1)?.status !== "low") return output
  const note = await startDiskRelief(cwd, runtime).catch(() => null)
  if (!note) return output
  const permissionDecisionReason = `${note}\n\n${specific.permissionDecisionReason ?? ""}`
  return { ...output, hookSpecificOutput: { ...specific, permissionDecisionReason } }
}
