import { realpathSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { dirname, join, sep } from "node:path"
import { getGitClient } from "../git/client.ts"
import { findGitWorkTree } from "../git-helpers.ts"

export type SkillTreeEntryKind = "directory" | "file" | "symlink"
export type SkillTree = ReadonlyMap<string, SkillTreeEntryKind>

const EXCLUDED_NAMES = new Set([".git", ".DS_Store", "node_modules"])

/** Git lists paths relative to the skill even when the checkout begins further up. */
async function trackedPaths(root: string): Promise<Set<string>> {
  const paths = new Set<string>()
  const cwd = realpathSync(root)
  if (!findGitWorkTree(cwd)) return paths
  const result = await getGitClient().run(["ls-files", "--cached", "-z", "--", "."], { cwd })
  if (result.exitCode !== 0) {
    throw new Error(`Cannot identify tracked skill files in ${root}: ${result.stderr.trim()}`)
  }
  for (const file of result.stdout.split("\0")) {
    if (!file) continue
    const parts = file.split("/")
    if (parts.some((part) => EXCLUDED_NAMES.has(part))) continue
    // Allow traversal to tracked children without admitting their local siblings.
    for (let path = parts.join(sep); path !== "."; path = dirname(path)) paths.add(path)
  }
  return paths
}

/**
 * Source manifests govern both conversion and sync. Consult the index only for
 * skills with hidden content, once per scan so a watch never caches stale paths.
 * Targets and project symlink checks still need the entire physical tree.
 */
export async function collectSkillTreeEntries(
  root: string,
  mode: "source" | "all"
): Promise<SkillTree> {
  const entries = new Map<string, SkillTreeEntryKind>()
  let tracked: Set<string> | undefined

  async function include(path: string, name: string, hidden: boolean) {
    if (mode === "all") return true
    if (EXCLUDED_NAMES.has(name)) return false
    if (!hidden) return true
    tracked ??= await trackedPaths(root)
    return tracked.has(path)
  }

  async function visit(directory: string, hidden: boolean) {
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = join(directory, entry.name)
      const insideHidden = hidden || entry.name.startsWith(".")
      if (!(await include(path, entry.name, insideHidden))) continue
      if (entry.isDirectory()) {
        entries.set(path, "directory")
        await visit(path, insideHidden)
      } else if (entry.isSymbolicLink()) entries.set(path, "symlink")
      else if (entry.isFile()) entries.set(path, "file")
    }
  }

  await visit("", false)
  return entries
}
