import { lstat } from "node:fs/promises"
import { resolve } from "node:path"

/** Both the agent hook and the shell shim can refuse a later restore. */
export const GIT_RESTORE_DENIAL =
  "Do not use `git restore` on populated or uncertain paths. " +
  "Even with separate commands, a later restore can still be refused. " +
  "Keep the original in place and copy it to a new path if you need a backup. " +
  "Review `git diff HEAD` in the target repository and edit only the changes you want to undo."

export async function isEmptyOrNonExistentFile(filePath: string): Promise<boolean> {
  try {
    const s = await lstat(filePath)
    if (!s.isFile()) return false
    return s.size === 0
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code
    return code === "ENOENT" || code === "ENOTDIR"
  }
}

const RESTORE_VALUE_FLAGS = new Set([
  "--source",
  "-s",
  "--pathspec-from-file",
  "--conflict",
  "--unified",
  "--inter-hunk-context",
])
const RESTORE_SWITCH_FLAGS = new Set([
  "--patch",
  "--ours",
  "--theirs",
  "--merge",
  "--quiet",
  "--progress",
  "--no-progress",
  "--ignore-unmerged",
  "--overlay",
  "--no-overlay",
  "--ignore-skip-worktree-bits",
  "--pathspec-file-nul",
  "--recurse-submodules",
  "--no-recurse-submodules",
])

interface RestoreLocations {
  staged: boolean
  worktree: boolean
}

function restoreShortFlags(token: string, locations: RestoreLocations): number | null {
  for (let index = 1; index < token.length; index++) {
    const flag = token[index]
    if (flag === "S") locations.staged = true
    else if (flag === "W") locations.worktree = true
    else if (flag === "s" || flag === "U") return index === token.length - 1 ? 1 : 0
    else if (!"pqm".includes(flag ?? "")) return null
  }
  return 0
}

function applyRestoreLongFlag(arg: string, locations: RestoreLocations): "next" | "ok" | "invalid" {
  if (arg === "--staged") {
    locations.staged = true
    return "ok"
  }
  if (arg === "--no-staged") {
    locations.staged = false
    return "ok"
  }
  if (arg === "--worktree") {
    locations.worktree = true
    return "ok"
  }
  if (arg === "--no-worktree") {
    locations.worktree = false
    return "ok"
  }
  const name = arg.split("=")[0]!
  if (RESTORE_VALUE_FLAGS.has(name)) return arg.includes("=") ? "ok" : "next"
  return RESTORE_SWITCH_FLAGS.has(arg) ? "ok" : "invalid"
}

function consumeRestoreFlag(
  arg: string,
  locations: RestoreLocations
): { valid: boolean; consumeNext: boolean } {
  if (arg.startsWith("--")) {
    const outcome = applyRestoreLongFlag(arg, locations)
    return { valid: outcome !== "invalid", consumeNext: outcome === "next" }
  }
  const consumed = restoreShortFlags(arg, locations)
  return { valid: consumed !== null, consumeNext: consumed === 1 }
}

function isIndexOnlyRestore(args: string[]): boolean {
  const locations: RestoreLocations = { staged: false, worktree: false }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--") break
    if (!arg.startsWith("-")) continue
    const result = consumeRestoreFlag(arg, locations)
    if (!result.valid) return false
    if (result.consumeNext) index++
  }
  return locations.staged && !locations.worktree
}

export interface GitRestoreExtraction {
  isGitRestore: boolean
  targets: string[]
  segmentCwd: string
  hasDynamicTarget: boolean
  indexOnly: boolean
}

function collectRestoreTargetPaths(tokens: string[]): {
  targets: string[]
  hasDynamicTarget: boolean
} {
  let i = 0
  const targets: string[] = []
  let inOptions = true

  while (i < tokens.length) {
    const token = tokens[i]!
    if (inOptions && token === "--") {
      inOptions = false
      i++
      continue
    }

    if (inOptions && token.startsWith("-")) {
      if (token === "--pathspec-from-file" || token.startsWith("--pathspec-from-file=")) {
        return { targets: [], hasDynamicTarget: true }
      }
      if (RESTORE_VALUE_FLAGS.has(token)) {
        i++
      }
      i++
      continue
    }

    targets.push(token)
    i++
  }

  return { targets, hasDynamicTarget: false }
}

/** Accept already-split Git arguments. A pathspec may match files even when no such literal file exists. */
export function restoreTargets(
  args: string[],
  segmentCwd: string,
  uncertainSyntax = false
): GitRestoreExtraction {
  const { targets, hasDynamicTarget } = collectRestoreTargetPaths(args)
  return {
    isGitRestore: true,
    targets,
    segmentCwd,
    hasDynamicTarget:
      hasDynamicTarget ||
      uncertainSyntax ||
      targets.some((path) => path.startsWith(":") || /[*?[]/.test(path)),
    indexOnly: !uncertainSyntax && isIndexOnlyRestore(args),
  }
}

export async function isPermittedRestoreExtraction(
  extraction: GitRestoreExtraction
): Promise<boolean> {
  if (extraction.indexOnly && (extraction.targets.length > 0 || extraction.hasDynamicTarget))
    return true
  if (extraction.hasDynamicTarget || extraction.targets.length === 0) return false
  for (const target of extraction.targets) {
    if (!(await isEmptyOrNonExistentFile(resolve(extraction.segmentCwd, target)))) return false
  }
  return true
}
