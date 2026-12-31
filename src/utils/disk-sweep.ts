import { lstat, mkdir, readdir, realpath, rename, rm, stat, utimes } from "node:fs/promises"
import { dirname, join } from "node:path"
import { PUBLIC_TMP_ROOT } from "../temp-paths.ts"
import { gitAt, listWorktrees } from "./git-worktree-state.ts"
import { spawnWithTimeout } from "./process-utils.ts"
import { workspaceRoots } from "./worktree-disk-relief.ts"

/** Long enough that a folder is not part of the work someone is doing today. */
const IDLE_MINUTES = 12 * 60
/** Smaller folders cost a rebuild without making a difference. */
const MIN_BYTES = 50 * 1024 ** 2
const MAX_DEPTH = 6
/** This runs in the background, and the largest folders are the slowest to measure. */
const PROBE_TIMEOUT_MS = 5 * 60_000
const DU_BATCH = 200

/**
 * Only folders that a package manager, bundler or runtime recreates without help.
 * Everything else in an old temp folder stays, because a report or script there can
 * be the only copy. `.turbo` itself is missing because it can hold a team link.
 */
const TEMP_CACHE =
  /\/(?:node_modules|\.next|\.turbo\/cache|\.vitest-cache|\.pnpm-store|metro-cache|node-compile-cache\/[^/]+|Library\/Caches|Library\/pnpm\/store|\.npm\/_cacache|\.bun\/install\/cache)$/
/** A checkout keeps its node_modules, because losing it would stop work there. */
const PROJECT_CACHES = [
  ".next",
  ".turbo/cache",
  "node_modules/.cache",
  "node_modules/.vitest-cache",
]
const VITEST_CACHE = /\/\.vitest-cache$/
/**
 * Daily use keeps these from ever being idle, and neither tool removes its old entries.
 * Both treat a missing entry as one they have not cached yet.
 */
const EXPENDABLE = /\/(?:\.vitest-cache|node-compile-cache\/[^/]+)$/
/** Claude keeps every session in here, two levels down. */
const CLAUDE_TEMP = /\/claude-\d+$/

const RECENT = ["-mmin", `-${IDLE_MINUTES}`]
/** Checkouts and virtual machine disks are never disposable, wherever they are. */
const KEEP = [
  ".git",
  "*.avd",
  "*.img",
  "*.qcow2",
  "*.raw",
  "*.vdi",
  "*.vmdk",
  "*.sparseimage",
  "*.sparsebundle",
].flatMap((name, i) => (i ? ["-o", "-name", name] : ["-name", name]))

interface OpenFiles {
  /** Open files and working directories. */
  open: string[]
  /** Working directories of web servers. */
  serving: string[]
}

export interface Usage extends OpenFiles {
  /** Whether Vitest is running anywhere. Its workers open cached modules by path. */
  vitest: boolean
}

/**
 * Runtimes that can serve a build. Agents, `adb` and proxies also accept connections
 * from a project folder for days, and would otherwise protect its caches forever.
 */
const SERVER = /^(?:node|bun|deno|next-server)\b/

export interface SweepScope {
  tempRoots: string[]
  /** Its repository's worktrees and neighbouring checkouts are included. */
  cwd: string | null
  /** Null when open files cannot be listed. Nothing is removed then. */
  usage: () => Promise<Usage | null>
}

export interface SweepTarget {
  path: string
  bytes: number
}

interface Candidate {
  path: string
  /** Nothing in here may be open or recently changed. */
  idle: string
  /** A server started in here can read the folder without holding it open. */
  owner: string
}

const inside = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`)

/** Parse `lsof -F pcfnT`: one field per line, grouped by process and then by file. */
export function parseUsage(text: string): OpenFiles {
  const usage: OpenFiles = { open: [], serving: [] }
  let command = ""
  let cwd = ""
  let fd = ""
  for (const line of text.split("\n")) {
    const value = line.slice(1)
    if (line[0] === "p") cwd = ""
    else if (line[0] === "c") command = value
    else if (line[0] === "f") fd = value
    else if (line[0] === "n" && value.startsWith("/")) {
      usage.open.push(value)
      if (fd === "cwd") cwd = value
    } else if (line === "TST=LISTEN" && SERVER.test(command)) usage.serving.push(cwd)
  }
  return usage
}

async function readUsage(): Promise<Usage | null> {
  const user = ["-u", String(process.getuid!())]
  const options = { timeoutMs: PROBE_TIMEOUT_MS }
  const [files, vitest] = await Promise.all([
    spawnWithTimeout(["/usr/sbin/lsof", "-nP", ...user, "-F", "pcfnT"], options),
    spawnWithTimeout(["/usr/bin/pgrep", ...user, "-f", "vitest"], options),
  ])
  // lsof exits 1 when any single file is unreadable, so judge it by what it listed.
  const usage = parseUsage(files.stdout)
  if (files.timedOut || !usage.open.length) return null
  // pgrep exits 1 only when it searched and found nothing.
  return { ...usage, vitest: vitest.exitCode !== 1 }
}

/** The daemon and each shell can have a different TMPDIR, so ask the system instead. */
export async function liveSweepScope(cwd: string | null): Promise<SweepScope> {
  const { stdout } = await spawnWithTimeout(["/usr/bin/getconf", "DARWIN_USER_TEMP_DIR"], {
    timeoutMs: PROBE_TIMEOUT_MS,
  })
  const tempRoots = [PUBLIC_TMP_ROOT, stdout.trim()].filter((path) => path.startsWith("/"))
  return { tempRoots, cwd, usage: () => readUsage().catch(() => null) }
}

async function isOwnDirectory(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null)
  if (!info?.isDirectory() || info.uid !== process.getuid?.()) return false
  return (await realpath(path).catch(() => null)) === path
}

async function subdirectories(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  return entries.filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name))
}

async function findCaches(dir: string, depth = 0): Promise<string[]> {
  if (TEMP_CACHE.test(dir)) return [dir]
  if (depth > MAX_DEPTH || dir.endsWith("/.git")) return []
  const found: string[] = []
  for (const path of await subdirectories(dir)) found.push(...(await findCaches(path, depth + 1)))
  return found
}

/** One busy Claude session must not protect what every other session left behind. */
async function leftovers(root: string): Promise<string[]> {
  const found: string[] = []
  for (const path of await subdirectories(root)) {
    if (!(await isOwnDirectory(path))) continue
    if (!CLAUDE_TEMP.test(path)) {
      found.push(path)
      continue
    }
    for (const group of await subdirectories(path)) found.push(...(await subdirectories(group)))
  }
  return found
}

async function tempCaches(roots: string[]): Promise<Candidate[]> {
  const found: Candidate[] = []
  // One root is usually a link, and candidates must be real paths.
  const real = await Promise.all(roots.map((path) => realpath(path).catch(() => path)))
  for (const root of new Set(real)) {
    for (const leftover of await leftovers(root)) {
      // Node versions share one cache folder. An old version is idle while others are busy.
      const shared = leftover.endsWith("/node-compile-cache")
      for (const path of await findCaches(leftover)) {
        const idle = shared ? path : leftover
        found.push({ path, idle, owner: idle })
      }
    }
  }
  return found
}

async function checkouts(cwd: string): Promise<Set<string>> {
  const trees = (await listWorktrees(cwd)).filter((tree) => !tree.bare && !tree.prunable)
  const roots = new Set(trees.map((tree) => tree.path))
  if (!trees[0]) return roots
  for (const path of await subdirectories(dirname(trees[0].path))) {
    if (await lstat(join(path, ".git")).catch(() => null)) roots.add(path)
  }
  return roots
}

async function projectCaches(cwd: string | null): Promise<Candidate[]> {
  if (!cwd) return []
  const found: Candidate[] = []
  for (const root of await checkouts(cwd).catch(() => [])) {
    const info = await lstat(root).catch(() => null)
    if (!info) continue
    for (const folder of await workspaceRoots(root, info.dev, Number.POSITIVE_INFINITY)) {
      for (const cache of PROJECT_CACHES) {
        const path = join(root, folder, cache)
        if (await isOwnDirectory(path)) found.push({ path, idle: path, owner: root })
      }
    }
  }
  return found
}

async function measure(paths: string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>()
  for (let start = 0; start < paths.length; start += DU_BATCH) {
    const batch = paths.slice(start, start + DU_BATCH)
    const { stdout } = await spawnWithTimeout(["/usr/bin/du", "-skx", ...batch], {
      timeoutMs: PROBE_TIMEOUT_MS,
    })
    for (const line of stdout.split("\n")) {
      const [size, path] = line.split("\t")
      if (path) sizes.set(path, Number(size) * 1024)
    }
  }
  return sizes
}

/** An unreadable folder or a slow search proves nothing, so it counts as a match. */
async function contains(dir: string, tests: string[]): Promise<boolean> {
  const { exitCode, stdout } = await spawnWithTimeout(
    ["/usr/bin/find", dir, "(", ...tests, ")", "-print", "-quit"],
    { timeoutMs: PROBE_TIMEOUT_MS }
  )
  return exitCode !== 0 || stdout !== ""
}

/** Inside a checkout the folder must be ignored, with nothing in it added by force. */
async function mayBeTracked(path: string): Promise<boolean> {
  const folder = dirname(path)
  const flags = ["--no-optional-locks", "-c", "core.fsmonitor=false"]
  try {
    await gitAt(folder, "rev-parse", "--show-toplevel")
  } catch (error) {
    return !String(error).includes("not a git repository")
  }
  return gitAt(folder, ...flags, "check-ignore", "--", path).then(
    () => false,
    () => true
  )
}

/** The checks that apply however recently a folder was used. */
async function isDisposable(path: string): Promise<boolean> {
  // lsof escapes unusual characters, so those paths could never match its output.
  if (!/^[ -[\]-~]+$/.test(path)) return false
  if (!(await isOwnDirectory(path)) || (await mayBeTracked(path))) return false
  return !(await contains(path, KEEP))
}

async function isAbandoned(candidate: Candidate, scope: SweepScope): Promise<boolean> {
  const { path, idle, owner } = candidate
  if ((await contains(idle, RECENT)) || !(await isDisposable(path))) return false
  // Last, so that as little time as possible passes before the folder is removed.
  const usage = await scope.usage()
  if (!usage) return false
  return (
    !usage.open.some((file) => inside(file, idle)) &&
    !usage.serving.some((dir) => inside(dir, owner))
  )
}

/** Only the tool that wrote it reads one of these, so a web server does not matter. */
async function isExpendable(path: string, scope: SweepScope): Promise<boolean> {
  if (!(await isDisposable(path))) return false
  const usage = await scope.usage()
  if (!usage || (usage.vitest && VITEST_CACHE.test(path))) return false
  return !usage.open.some((file) => inside(file, path))
}

const largestFirst = (a: SweepTarget, b: SweepTarget) => b.bytes - a.bytes

/**
 * Yield what can be removed now, largest first. Temp leftovers come before project
 * caches, which someone will have to rebuild. Caches in daily use come last, because
 * losing one slows the next run. Each folder is checked as it is reached, so a caller
 * that stops early or removes as it goes sees current answers.
 */
export async function* sweepTargets(scope: SweepScope): AsyncGenerator<SweepTarget> {
  const inUse: SweepTarget[] = []
  for (const find of [() => tempCaches(scope.tempRoots), () => projectCaches(scope.cwd)]) {
    const candidates = await find()
    const sizes = await measure(candidates.map(({ path }) => path))
    const worthwhile = candidates
      .map((candidate) => ({ ...candidate, bytes: sizes.get(candidate.path) ?? 0 }))
      .filter(({ bytes }) => bytes >= MIN_BYTES)
    for (const candidate of worthwhile.sort(largestFirst)) {
      const { path, bytes } = candidate
      if (await isAbandoned(candidate, scope)) yield { path, bytes }
      else if (EXPENDABLE.test(path)) inUse.push({ path, bytes })
    }
  }
  for (const target of inUse.sort(largestFirst)) {
    if (await isExpendable(target.path, scope)) yield target
  }
}

/**
 * Move the folder aside in one step, so a build that starts now finds no cache instead
 * of half of one. A rename cannot leave the volume, and freeing another volume would not
 * help. The next sweep finishes a removal that was interrupted.
 */
export async function discard(path: string, holding: string): Promise<void> {
  await mkdir(holding, { recursive: true })
  const parent = dirname(path)
  const { atime, mtime } = await stat(parent)
  const moved = join(holding, crypto.randomUUID())
  await rename(path, moved)
  // Otherwise this removal would make the rest of the leftover look recently used.
  await utimes(parent, atime, mtime).catch(() => {})
  await rm(moved, { recursive: true, force: true })
}
