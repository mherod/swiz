import { readdir } from "node:fs/promises"
import { getGitClient } from "../git/client.ts"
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

export async function checkCheckout(tree: Worktree, removing = false): Promise<string | null> {
  const gitDir = await gitAt(tree.path, "rev-parse", "--absolute-git-dir")
  const files = await readdir(gitDir.trimEnd())
  if (worktreeOperation(files) || (removing && files.some((file) => file.endsWith(".lock"))))
    return `Finish the Git operation in progress in ${tree.path} first.`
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
      reason: `The linked checkout has unmerged commits. Preview them with swiz worktree mainline ${quotePosixShellArg(source.path)}.`,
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

export async function removalProblem(primary: Worktree, source: Worktree): Promise<string | null> {
  if (source.locked) return `The linked checkout at ${source.path} is locked.`
  const issue = await linkedCommitProblem(primary, source)
  return issue?.reason ?? checkCheckout(source, true)
}
