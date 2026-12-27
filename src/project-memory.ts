import { existsSync, lstatSync, readlinkSync } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import {
  canonicalizePath,
  isPathWithinRoot,
  resolveProjectIdentityResolution,
} from "./project-identity.ts"

export interface ProjectMemoryLocation {
  root: string
  rules: string
  directory: string
  index: string
}

export const PROJECT_GUIDE_ADVICE =
  "Use /update-memory for durable rules in the nearest repository guide. Prefer AGENTS.md over CLAUDE.md in the same directory and edit a linked pair only once."

export const PROJECT_MEMORY_GUIDANCE =
  `${PROJECT_GUIDE_ADVICE} ` +
  "Keep retained project notes and their index in .swiz/memory/. " +
  "If host policy requires external storage, report that conflict with swiz doctor; " +
  "do not bypass higher-priority instructions or claim a migration is complete."

const GUIDE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const

export function isProjectGuide(path: string): boolean {
  const name = basename(path)
  return GUIDE_NAMES.some((guide) => name === guide)
}

/** Inspect both entries without dereferencing an unverified symlink. */
export function guideInDirectory(directory: string): string | null {
  const entries = GUIDE_NAMES.map((name) => {
    const path = join(directory, name)
    return { name, path, stat: lstatSync(path, { throwIfNoEntry: false }) }
  })
  const preferred = entries.find((entry) => entry.stat?.isFile())
  for (const { path, stat } of entries) {
    if (!stat || (stat.isFile() && stat.nlink === 1)) continue
    if (stat.isSymbolicLink() && preferred) {
      if ([preferred.name, `./${preferred.name}`].includes(readlinkSync(path))) continue
    }
    throw new Error(
      `Unsafe guide at ${path}. Expected a regular file or a relative link to its regular sibling.`
    )
  }
  return preferred?.path ?? null
}

/** Only a missing pair permits an upward search. Never cross a worktree or Git root. */
export function nearestProjectGuide(cwd: string, root: string): string | null {
  let directory = canonicalizePath(resolve(cwd))
  while (isPathWithinRoot(directory, root)) {
    const guide = guideInDirectory(directory)
    if (guide || directory === root) return guide
    directory = dirname(directory)
  }
  throw new Error(`Guide lookup escaped the repository at ${root}`)
}

/** Edits target an explicit file. Never project one independent guide's edit onto the other. */
export function physicalMemoryEditPath(path: string): string {
  if (isProjectGuide(path)) guideInDirectory(dirname(path))
  return canonicalMemoryPath(path)
}

/** Resolve existing ancestors too, so a not-yet-created file cannot escape via a symlink. */
export function canonicalMemoryPath(path: string): string {
  const absolute = resolve(path)
  if (existsSync(absolute)) return canonicalizePath(absolute)
  const parent = dirname(absolute)
  if (parent === absolute) return absolute
  return join(canonicalMemoryPath(parent), absolute.slice(parent.length))
}

export function assertMemoryPathWithinRoot(path: string, root: string): void {
  if (!isPathWithinRoot(canonicalMemoryPath(path), root)) {
    throw new Error("Memory destination escapes its owning repository")
  }
}

export async function resolveProjectMemory(cwd: string): Promise<ProjectMemoryLocation | null> {
  // The migration manifest guard can pass a filename rather than a directory.
  const target = canonicalMemoryPath(cwd)
  const scope = lstatSync(target, { throwIfNoEntry: false })?.isFile() ? dirname(target) : target
  const identity = await resolveProjectIdentityResolution(scope)
  if (!identity.isGitRepo) return null
  const root = identity.canonicalRoot
  const rules = nearestProjectGuide(scope, root) ?? join(root, "AGENTS.md")
  const memoryDir = join(root, ".swiz", "memory")
  assertMemoryPathWithinRoot(rules, root)
  assertMemoryPathWithinRoot(memoryDir, root)
  assertMemoryPathWithinRoot(join(memoryDir, "MEMORY.md"), root)
  return { root, rules, directory: memoryDir, index: join(memoryDir, "MEMORY.md") }
}

export function isProjectMemoryPath(path: string, location: ProjectMemoryLocation): boolean {
  const target = canonicalMemoryPath(path)
  if (!isPathWithinRoot(target, location.root)) return false
  return (
    target === canonicalMemoryPath(location.rules) ||
    (isPathWithinRoot(target, location.directory) && target.endsWith(".md"))
  )
}

export async function projectMemorySources(
  location: ProjectMemoryLocation
): Promise<Array<{ label: string; path: string }>> {
  const sources = [
    { label: "Project rules", path: location.rules },
    { label: "Project memory", path: location.index },
  ]
  if (!existsSync(location.directory)) return sources
  for (const entry of await readdir(location.directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === "MEMORY.md") continue
    sources.push({
      label: `Project memory (${entry.name})`,
      path: join(location.directory, entry.name),
    })
  }
  return sources
}

/** Only the selected guide and this repository's own notes satisfy capture. */
export async function projectMemoryRecentlyUpdated(
  location: ProjectMemoryLocation
): Promise<boolean> {
  const cutoff = Date.now() - 30 * 60_000
  for (const { path } of await projectMemorySources(location)) {
    const info = await stat(path).catch(() => null)
    if (info?.isFile() && info.mtimeMs > cutoff) return true
  }
  return false
}
