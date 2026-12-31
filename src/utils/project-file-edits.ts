/**
 * Find the project files that a throwaway script would change.
 *
 * Agents should change these with the Edit and Write tools, where each change can be reviewed.
 * A script counts as throwaway when it, or an edit list it loads, is not committed. Committed
 * generators belong to the project, so they may rewrite their own output.
 */

import { stat } from "node:fs/promises"
import { basename, dirname, resolve } from "node:path"
import { git } from "../git-helpers.ts"
import { resolveProjectRoot } from "../project-identity.ts"
import { findPythonWrites } from "./python-write-detection.ts"
import { findFileWrites } from "./source-write-detection.ts"

export interface EditingScript {
  /** Absolute path. The `.py` extension selects Python. */
  path: string
  body: string
  /** Folder the script runs in. */
  cwd: string
  args?: string[]
  /** Paths whose content this command supplies, so any committed version does not count. */
  unsaved?: string[]
  readModule?: (path: string) => Promise<string>
  /** Leaves out files such as those in temporary and build folders. */
  ignore: (path: string) => boolean
}

const MAX_LISTED = 8
const MAX_TARGETS = 64
/** Part of a path that could not be worked out. */
const UNKNOWN = "…"

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function isCommitted(path: string): Promise<boolean> {
  const name = basename(path)
  return (await git(["ls-tree", "--name-only", "HEAD", "--", name], dirname(path))) !== ""
}

/** The tracked files that a path or a pattern such as `docs/*.md` names. */
async function trackedFiles(path: string): Promise<string[]> {
  if (!path.includes("*")) {
    if (!(await isFile(path))) return []
    const tracked = await git(["ls-files", "--", basename(path)], dirname(path))
    return tracked ? [path] : []
  }
  const root = await resolveProjectRoot(dirname(path))
  const listed = await git(["ls-files", "--", path], root)
  return listed ? listed.split("\n").map((file) => resolve(root, file)) : []
}

/** `join(root, "README.md")` with an unknown root most likely means this project's own file. */
function placements(target: string, cwd: string, root: string): string[] {
  const known = target.replace(new RegExp(`^${UNKNOWN}/+`), "")
  if (!known || known.includes(UNKNOWN)) return []
  return known === target ? [resolve(cwd, target)] : [resolve(cwd, known), resolve(root, known)]
}

/** The project files that a script can write to, given the targets of its write calls. */
export async function existingProjectFiles(
  targets: string[],
  cwd: string,
  ignore: (path: string) => boolean
): Promise<string[]> {
  if (targets.length === 0) return []
  const root = await resolveProjectRoot(cwd)
  const paths = new Set(targets.flatMap((target) => placements(target, cwd, root)))
  const candidates = [...paths].filter((path) => !ignore(path)).slice(0, MAX_TARGETS)
  const found = await Promise.all(candidates.map(trackedFiles))
  return [...new Set(found.flat())].filter((path) => !ignore(path))
}

/** A short bullet list for a hook message. */
export function listFiles(files: string[]): string {
  const lines = files.slice(0, MAX_LISTED).map((file) => `  • ${file}`)
  const hidden = files.length - lines.length
  if (hidden > 0) lines.push(`  • and ${hidden} more`)
  return lines.join("\n")
}

export async function findProjectFileEdits(script: EditingScript): Promise<string[]> {
  const { path, body, cwd, args, unsaved = [], ignore } = script
  const loaded = new Set([path])
  const readModule = (module: string) => {
    loaded.add(module)
    return script.readModule?.(module) ?? Bun.file(module).text()
  }
  const writes = path.endsWith(".py")
    ? findPythonWrites(body, args)
    : await findFileWrites(body, { path, cwd, args, readModule })
  const targets = writes.flatMap((write) => write.targets)
  const files = await existingProjectFiles(targets, cwd, ignore)
  if (files.length === 0 || unsaved.some((file) => loaded.has(file))) return files

  const committed = await Promise.all([...loaded].map(isCommitted))
  return committed.every(Boolean) ? [] : files
}
