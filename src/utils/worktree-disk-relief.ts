import { lstat, readdir, realpath } from "node:fs/promises"
import { join, sep } from "node:path"
import { gitAt, listWorktrees } from "./git-worktree-state.ts"

const OUTPUTS = new Set([".next", ".turbo", ".build", "dist", "build", "target", "coverage"])
const MAX_TARGETS = 4
const TIMEOUT_MS = 500

async function localDirectory(path: string, device: number, checkout = false): Promise<boolean> {
  const info = await lstat(path).catch(() => null)
  if (!info?.isDirectory() || info.dev !== device) return false
  if (checkout) return (await realpath(path)) === path
  // An ignored directory can itself contain an independent checkout.
  return lstat(join(path, ".git")).then(
    () => false,
    (error) => error.code === "ENOENT"
  )
}

/** Inspect only the checkout and immediate workspaces. Never walk output contents. */
export async function workspaceRoots(root: string, device: number, limit = 6): Promise<string[]> {
  const roots = [""]
  for (const group of ["apps", "packages"]) {
    const dir = join(root, group)
    if (!(await localDirectory(dir, device))) continue
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries.filter((item) => item.isDirectory()).slice(0, limit)) {
      roots.push(join(group, entry.name))
    }
  }
  return roots
}

async function outputPaths(root: string, device: number, deadline: number): Promise<string[]> {
  const paths: string[] = []
  for (const folder of await workspaceRoots(root, device)) {
    if (performance.now() >= deadline) return []
    const dir = join(root, folder)
    if (folder && !(await localDirectory(dir, device))) continue
    const names = await readdir(dir).catch(() => [])
    for (const name of names.filter((entry) => OUTPUTS.has(entry))) {
      const path = join(dir, name)
      if (await localDirectory(path, device)) paths.push(join(folder, name))
    }
  }
  // Workspace-local Turbo logs are less useful than the checkout cache or built applications.
  const nestedTurbo = (path: string) => Number(path.endsWith("/.turbo"))
  return paths.sort((a, b) => nestedTurbo(a) - nestedTurbo(b))
}

async function checkoutTargets(root: string, device: number, deadline: number): Promise<string[]> {
  if (!(await localDirectory(root, device, true))) return []
  const paths = await outputPaths(root, device, deadline)
  if (!paths.length || performance.now() >= deadline) return []
  // Use the checkout's index so even force-added files disqualify an ignored output tree.
  const flags = ["--no-optional-locks", "-c", "core.fsmonitor=false"]
  const ignored = await gitAt(root, ...flags, "check-ignore", "--", ...paths)
  const matches = new Set(ignored.split("\n"))
  return paths.filter((path) => matches.has(path)).map((path) => join(root, path))
}

async function discover(cwd: string, deadline: number, found: string[][]): Promise<void> {
  const here = await realpath(cwd)
  const [info, trees] = await Promise.all([lstat(here), listWorktrees(here)])
  const roots = trees.filter((tree) => !tree.bare && !tree.prunable).map((tree) => tree.path)
  const current = roots.findLast((path) => path === here || here.startsWith(path + sep))
  const siblings = roots.filter((path) => path !== current)
  const codex = (path: string) => Number(path.includes("/.codex/worktrees/"))
  siblings.sort((a, b) => codex(b) - codex(a))
  const selected = siblings.slice(0, 3)
  if (current) selected.push(current)
  for (const root of selected) {
    if (found.length >= MAX_TARGETS || performance.now() >= deadline) break
    const targets = await checkoutTargets(root, info.dev, deadline).catch(() => [])
    if (targets.length) found.push(targets.slice(0, MAX_TARGETS))
  }
}

/** Best-effort suggestions share one deadline across Git and filesystem reads. */
export async function worktreeReliefTargets(cwd: string, budgetMs = TIMEOUT_MS): Promise<string[]> {
  const found: string[][] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, budgetMs)
  })
  try {
    await Promise.race([discover(cwd, performance.now() + budgetMs, found), timeout])
    // Offer one candidate per checkout before listing more from any individual workspace.
    const choices: string[] = []
    for (let i = 0; i < MAX_TARGETS; i++) {
      for (const paths of found) {
        const target = paths[i]
        if (target) choices.push(target)
      }
    }
    return choices.slice(0, MAX_TARGETS)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}
