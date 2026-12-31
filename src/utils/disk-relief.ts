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
const FOLLOW_MS = 200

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

export async function liveReliefRuntime(): Promise<ReliefRuntime | null> {
  const home = await liveHome()
  if (!home) return null
  return {
    home,
    command: [process.execPath, join(import.meta.dir, "disk-relief-run.ts")],
    freeBytes: () => getFreeDiskBytes(home),
    now: Date.now,
  }
}

const logPath = (runtime: ReliefRuntime) => join(runtime.home, ".swiz/disk-relief.log")

/** A detached run outlives its caller. Ctrl-C stops an attached one with it. */
async function launch(command: string[], logFile: string, detached: boolean) {
  const log = await open(logFile, "w")
  try {
    return Bun.spawn(command, {
      cwd: import.meta.dir,
      env: process.env,
      detached,
      stdin: "ignore",
      stdout: log.fd,
      stderr: log.fd,
    })
  } finally {
    await log.close()
  }
}

type Run = Awaited<ReturnType<typeof launch>>

async function readState(path: string): Promise<ReliefState | null> {
  const state = await Bun.file(path)
    .json()
    .catch(() => null)
  return Number.isInteger(state?.pid) && Number.isFinite(state?.startedAt) ? state : null
}

const RETRY = "Run `sleep 25`, check `df -h`, then retry. Do not start another cleanup."

const isRunning = ({ pid }: ReliefState, age: number) =>
  age >= 0 && age < MAX_RUN_MS && pidAlive(pid)

function describePrevious(state: ReliefState, age: number): string | null {
  if (age < 0 || age >= COOLDOWN_MS) return null
  const minutes = `${Math.floor(age / MINUTE_MS)} min ago`
  if (isRunning(state, age)) {
    return `**Swiz is already freeing disk space (started ${minutes}).** ${RETRY}`
  }
  return `Swiz removed what it safely could ${minutes} and space is still low. \`~/.swiz/disk-relief.log\` lists what it did. Free more space with the steps below.`
}

/** Start the only run on this machine, or return the reason `refuse` gives not to. */
async function claimAndLaunch(
  runtime: ReliefRuntime,
  cwd: string,
  detached: boolean,
  refuse: (previous: ReliefState, age: number) => string | null
): Promise<Run | string> {
  // The daemon and the CLI have different temp directories, so share state in home.
  const dir = join(runtime.home, ".swiz")
  const statePath = join(dir, "disk-relief.json")
  const claim = async () => {
    const startedAt = runtime.now()
    const previous = await readState(statePath)
    const refusal = previous && refuse(previous, startedAt - previous.startedAt)
    if (refusal) return refusal
    // Record the attempt first. If the disk is too full to write this, a launch that
    // left no record would be repeated by every blocked command.
    await Bun.write(statePath, JSON.stringify({ pid: process.pid, startedAt }))
    const run = await launch([...runtime.command, cwd], logPath(runtime), detached)
    await Bun.write(statePath, JSON.stringify({ pid: run.pid, startedAt }))
    return run
  }
  await mkdir(dir, { recursive: true })
  return withFileLock(join(dir, "disk-relief.lock"), claim, LOCK_TIMEOUT_MS)
}

/** Copy the log to `write` as the run adds to it. */
async function follow(run: Run, path: string, write: (chunk: Uint8Array) => void): Promise<void> {
  let copied = 0
  const copy = async () => {
    const added = await Bun.file(path).slice(copied).bytes()
    copied += added.length
    if (added.length) write(added)
  }
  while (run.exitCode === null && run.signalCode === null) {
    await copy()
    await Promise.race([run.exited, Bun.sleep(FOLLOW_MS)])
  }
  await copy()
}

/**
 * Run the cleanup now because someone asked for it, and show its progress. They may be
 * clearing space before it runs out, so the minimum and the cooldown do not apply.
 */
export async function runDiskRelief(
  runtime: ReliefRuntime,
  cwd: string,
  write: (chunk: Uint8Array) => void
): Promise<void> {
  const run = await claimAndLaunch(runtime, cwd, false, (previous, age) =>
    isRunning(previous, age)
      ? "Swiz is already freeing disk space. Its progress is in ~/.swiz/disk-relief.log."
      : null
  )
  if (typeof run === "string") throw new Error(run)
  await follow(run, logPath(runtime), write)
  if (run.exitCode !== 0) {
    throw new Error(`The cleanup stopped early (${run.signalCode ?? `exit ${run.exitCode}`}).`)
  }
}

/**
 * Start one background cleanup and say what the blocked agent should do next.
 * Returns null when cleanup cannot help or cannot be done safely.
 */
export async function startDiskRelief(
  cwd = "",
  given?: ReliefRuntime | null
): Promise<string | null> {
  const runtime = given === undefined ? await liveReliefRuntime() : given
  if (!runtime) return null
  // Relief covers the home volume. A shortage elsewhere needs a different remedy.
  const free = await runtime.freeBytes()
  if (free === null || free >= MIN_FREE_DISK_BYTES) return null
  const run = await claimAndLaunch(runtime, cwd, true, describePrevious)
  if (typeof run === "string") return run
  run.unref()
  return `**Swiz started freeing disk space in the background.** It usually takes a few minutes. ${RETRY}`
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
