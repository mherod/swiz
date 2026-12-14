import { readdir, realpath } from "node:fs/promises"
import { basename, join } from "node:path"
import { getGitClient } from "../git/client.ts"
import { isNodeModulesPath } from "../node-modules-path.ts"
import { isPathInsideRoot } from "../session-edit-identity.ts"
import { quotePosixShellArg } from "./shell-patterns.ts"

export interface Worktree {
  path: string
  head: string
  branch?: string
  detached: boolean
  bare: boolean
  prunable: boolean
  locked: boolean
}

export async function gitAt(path: string, ...args: string[]): Promise<string> {
  const result = await getGitClient().run(["-C", path, ...args])
  if (result.exitCode !== 0)
    throw new Error(result.stderr.trim() || result.stdout.trim() || `Git failed in ${path}`)
  return result.stdout
}

/** Git always reports the primary checkout first. NUL delimiters preserve unusual paths. */
export async function listWorktrees(cwd: string): Promise<Worktree[]> {
  const raw = await gitAt(cwd, "worktree", "list", "--porcelain", "-z")
  return raw
    .split("\0\0")
    .filter(Boolean)
    .map((entry) => {
      const fields = entry.split("\0")
      const value = (prefix: string) =>
        fields.find((f) => f.startsWith(prefix))?.slice(prefix.length)
      const path = value("worktree ")
      if (!path) throw new Error("Git did not report a worktree path.")
      return {
        path,
        head: value("HEAD ") ?? "",
        branch: value("branch refs/heads/"),
        detached: fields.includes("detached"),
        bare: fields.includes("bare"),
        prunable: fields.some((f) => /^prunable(?: |$)/.test(f)),
        locked: fields.some((f) => /^locked(?: |$)/.test(f)),
      }
    })
}

const operationMarkers = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["MERGE_HEAD", "merge"],
  ["sequencer", "Git sequence"],
  ["BISECT_LOG", "bisect"],
] as const

export function worktreeOperation(files: string[]): (typeof operationMarkers)[number][1] | null {
  return operationMarkers.find(([marker]) => files.includes(marker))?.[1] ?? null
}

export async function checkCheckout(
  tree: Pick<Worktree, "path" | "head">,
  removing = false
): Promise<string | null> {
  const gitDir = await gitAt(tree.path, "rev-parse", "--absolute-git-dir")
  const files = await readdir(gitDir.trimEnd())
  const operation = worktreeOperation(files)
  if (operation) return `Finish the Git operation in progress (${operation}) in ${tree.path} first.`
  if (removing && files.some((file) => file.endsWith(".lock")))
    return `A Git lock is present in ${tree.path}. Wait for the operation to finish.`
  const status = await gitAt(
    tree.path,
    "--no-optional-locks",
    ...(removing ? ["--no-replace-objects", "-c", "core.fsmonitor=false"] : []),
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignore-submodules=none"
  )
  if (status) return `Preserve uncommitted changes in ${tree.path} first.`
  const head = await gitAt(tree.path, "rev-parse", "--verify", "HEAD")
  if (head.trim() !== tree.head) return `HEAD changed in ${tree.path}. Preview again.`
  return null
}

/** Removing a worktree also discards its private HEAD reflog. */
async function unreferencedCommit(source: Worktree): Promise<string | null> {
  const log = await gitAt(
    source.path,
    "--no-replace-objects",
    "reflog",
    "show",
    "--no-show-signature",
    "--format=%H",
    "HEAD",
    "--"
  )
  const tips = [...new Set(log.split("\n").filter((id) => id && id !== source.head))]
  // Bound the argument list even for long-lived worktrees.
  const batchSize = 256
  for (let start = 0; start < tips.length; start += batchSize) {
    const missing = await gitAt(
      source.path,
      "--no-replace-objects",
      "rev-list",
      "-1",
      ...tips.slice(start, start + batchSize),
      "--not",
      "--all",
      "--"
    )
    if (missing.trim()) return missing.trim()
  }
  return null
}

/** Shared by the cleanup preview and Stop. Neither should strand work in a private reflog. */
export async function linkedCommitProblem(
  primary: Worktree,
  source: Worktree
): Promise<{ reason: string; next: string } | null> {
  const ancestry = await getGitClient().run([
    "-C",
    primary.path,
    "--no-replace-objects",
    "merge-base",
    "--is-ancestor",
    source.head,
    primary.head,
  ])
  if (ancestry.exitCode === 1)
    return {
      reason: `The linked checkout has unmerged commits.\nPreview them with swiz worktree mainline ${quotePosixShellArg(source.path)}.`,
      next: "From the linked worktree root, preview `swiz worktree mainline .` and review the commits before applying.",
    }
  if (ancestry.exitCode !== 0)
    throw new Error(`Could not verify the linked commit's ancestry. ${ancestry.stderr.trim()}`)

  const missing = await unreferencedCommit(source)
  if (missing)
    return {
      reason: `Removal would discard the worktree reflog for unreferenced commit ${missing}. Preserve it on a branch or tag first.`,
      next: `Review the earlier detached commit with \`git show ${missing.slice(0, 12)}\` and preserve it on a local tag.`,
    }

  // Status and even unforced removal can miss tracked edits hidden by index flags.
  const entries = await gitAt(source.path, "ls-files", "-v", "-z")
  if (entries.split("\0").some((entry) => /^[a-zS] /.test(entry)))
    return {
      reason: "Cannot verify local changes hidden by assume-unchanged or skip-worktree flags.",
      next: "Inspect `git ls-files -v` for hidden tracked edits and preserve them before leaving this checkout.",
    }
  return null
}

// An ignore rule alone says nothing about whether a file can be regenerated.
const outputDirectory =
  /(?:^|\/)(?:dist|build|out|target|coverage|\.next|\.nuxt|\.turbo|\.cache|\.parcel-cache|__pycache__)\//

function disposableOutput(path: string): boolean {
  const name = basename(path)
  if (/^\.env(?:\.|$)/i.test(name)) return false
  return (
    isNodeModulesPath(path) ||
    outputDirectory.test(path) ||
    /\.(?:generated|tsbuildinfo|pyc|class|lcov)$/.test(name) ||
    name === ".eslintcache" ||
    name === ".DS_Store"
  )
}

async function identicalFiles(left: string, right: string): Promise<boolean> {
  const a = Bun.file(left)
  const b = Bun.file(right)
  const [aStat, bStat] = await Promise.all([a.stat(), b.stat()])
  if (!aStat.isFile() || !bStat.isFile() || aStat.size !== bStat.size) return false
  // Compare raw bytes in bounded chunks, without Git filters or text decoding.
  const chunk = 64 * 1024
  for (let start = 0; start < aStat.size; start += chunk) {
    const end = Math.min(start + chunk, aStat.size)
    const [x, y] = await Promise.all([a.slice(start, end).bytes(), b.slice(start, end).bytes()])
    if (x.length !== end - start || !Bun.deepEquals(x, y)) return false
  }
  return true
}

async function ignoredCopyProblem(primary: Worktree, source: Worktree, path: string) {
  const local = join(source.path, path)
  const copy = join(primary.path, path)
  const label = `Preserve ignored file ${JSON.stringify(path)} before removal.`
  try {
    // A symlink or a path inside a nested checkout could lose its target on removal.
    if (
      isPathInsideRoot(source.path, copy) ||
      (await realpath(local)) !== local ||
      (await realpath(copy)) !== copy
    )
      return `${label} Cannot verify an independent copy in the primary checkout.`
    if (!(await identicalFiles(local, copy)))
      return `${label} Its contents differ from the primary checkout.`
    return null
  } catch (error) {
    const failure = error as { code?: string; path?: string }
    if (failure.code === "ENOENT" && failure.path === copy)
      return `${label} The matching file is missing from the primary checkout.`
    return `${label} Cannot verify a matching file in the primary checkout.`
  }
}

async function ignoredFileProblem(primary: Worktree, source: Worktree): Promise<string | null> {
  // Enumerate files individually, including inside ignored directories.
  const result = await getGitClient().run([
    "-C",
    source.path,
    "-c",
    "core.fsmonitor=false",
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
  ])
  // Git can warn about an unreadable directory and still exit successfully.
  if (result.exitCode !== 0 || result.stderr.trim())
    return "Could not check all ignored files. Inspect the linked checkout before removal."
  for (const path of result.stdout.split("\0")) {
    if (!path || disposableOutput(path)) continue
    const problem = await ignoredCopyProblem(primary, source, path)
    if (problem) return problem
  }
  return null
}

export async function removalProblem(primary: Worktree, source: Worktree): Promise<string | null> {
  if (source.locked) return `The linked checkout at ${source.path} is locked.`
  const issue = await linkedCommitProblem(primary, source)
  return issue?.reason ?? (await checkCheckout(source, true)) ?? ignoredFileProblem(primary, source)
}
