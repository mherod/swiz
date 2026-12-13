import { readdir, realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { getCollaborationModePolicy } from "../collaboration-policy.ts"
import { getGitClient } from "../git/client.ts"
import { settingsStore } from "../settings.ts"
import type { Command } from "../types.ts"
import { getDefaultBranch } from "../utils/git-utils.ts"
import { quotePosixShellArg } from "../utils/shell-patterns.ts"

interface Worktree {
  path: string
  head: string
  branch?: string
  bare: boolean
  prunable: boolean
  locked: boolean
}

const usage = "swiz worktree list | swiz worktree mainline <path> [--apply]"

async function gitAt(path: string, ...args: string[]): Promise<string> {
  const result = await getGitClient().run(["-C", path, ...args])
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `Git failed in ${path}`)
  return result.stdout
}

/** Git always reports the primary checkout first. NUL delimiters preserve unusual paths. */
async function listWorktrees(cwd: string): Promise<Worktree[]> {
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
        bare: fields.includes("bare"),
        prunable: fields.some((f) => /^prunable(?: |$)/.test(f)),
        locked: fields.some((f) => /^locked(?: |$)/.test(f)),
      }
    })
}

function describeWorktree(tree: Worktree, index: number): string {
  const label = tree.bare ? "bare" : (tree.branch ?? "detached")
  return [
    index === 0 ? "primary" : "linked",
    quotePosixShellArg(tree.path),
    label,
    tree.head.slice(0, 12),
    tree.locked && "locked",
    tree.prunable && "prunable",
  ]
    .filter(Boolean)
    .join("  ")
}

const operationMarkers = new Set([
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
])

async function checkCheckout(tree: Worktree): Promise<string | null> {
  const gitDir = await gitAt(tree.path, "rev-parse", "--absolute-git-dir")
  if ((await readdir(gitDir.trimEnd())).some((file) => operationMarkers.has(file)))
    return `Finish the Git operation in progress in ${tree.path} first.`
  const status = await gitAt(
    tree.path,
    "--no-optional-locks",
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

async function destinationBranch(primary: Worktree, source: Worktree): Promise<string> {
  if (primary.bare || !primary.branch)
    throw new Error("The primary checkout needs an attached default branch.")
  const branch = await getDefaultBranch(primary.path)
  if (primary.branch !== branch) {
    throw new Error(
      `The primary checkout at ${primary.path} must be on ${branch}. It is on ${primary.branch}.`
    )
  }
  if (source.prunable || !source.head || !primary.head)
    throw new Error("Both checkouts need an available commit.")
  return branch
}

async function integrationPolicy(primary: Worktree): Promise<string | null> {
  const settings = await settingsStore.effective(primary.path)
  const policy = getCollaborationModePolicy(settings.collaborationMode)
  if (settings.strictNoDirectMain || (!settings.trunkMode && policy.requirePullRequest))
    return "This project requires a pull request. Use the project's review workflow."
  return null
}

async function fastForward(primary: Worktree, branch: string, head: string): Promise<void> {
  // Pin the source commit and recheck the destination immediately before the only write.
  const ref = await gitAt(primary.path, "symbolic-ref", "HEAD")
  const before = await gitAt(primary.path, "rev-parse", "--verify", "HEAD")
  if (ref.trim() !== `refs/heads/${branch}` || before.trim() !== primary.head)
    throw new Error("Primary branch changed. Preview again.")
  await gitAt(
    primary.path,
    "merge",
    "--ff-only",
    "--no-squash",
    "--no-autostash",
    "--no-overwrite-ignore",
    head
  )
  const after = await gitAt(primary.path, "rev-parse", "--verify", "HEAD")
  if (after.trim() !== head)
    throw new Error("Unexpected HEAD after merge. Inspect the primary checkout.")
}

async function mainline(primary: Worktree, source: Worktree, apply: boolean): Promise<string> {
  const branch = await destinationBranch(primary, source)
  const range = `${primary.head}..${source.head}`
  const [counts, primaryProblem, sourceProblem, policyProblem] = await Promise.all([
    gitAt(primary.path, "rev-list", "--left-right", "--count", `${primary.head}...${source.head}`),
    checkCheckout(primary),
    checkCheckout(source),
    integrationPolicy(primary),
  ])
  const [behind, ahead] = counts.trim().split(/\s+/).map(Number)
  const summary = [
    `Source  ${describeWorktree(source, 1)}`,
    `Target  ${describeWorktree(primary, 0)}`,
    `${ahead} ahead, ${behind} behind ${branch}.`,
  ]
  if (ahead === 0)
    return [...summary, "All committed changes are already in the primary checkout.", sourceProblem]
      .filter(Boolean)
      .join("\n")

  const review = `git -C ${quotePosixShellArg(primary.path)} log --reverse --oneline ${range}`
  const issue =
    primaryProblem ??
    sourceProblem ??
    policyProblem ??
    (behind === 0
      ? null
      : "Histories have diverged. Review the commits and integrate selected changes through the project's merge workflow.")
  if (issue && apply) throw new Error(`${issue}\n${review}`)
  if (!apply) {
    const commits = await gitAt(primary.path, "log", "--oneline", "--no-decorate", "-10", range)
    return [
      ...summary,
      commits.trimEnd(),
      review,
      issue ??
        `To fast-forward the primary checkout, run swiz worktree mainline ${quotePosixShellArg(source.path)} --apply`,
    ].join("\n")
  }

  await fastForward(primary, branch, source.head)
  return [
    ...summary,
    `Fast-forwarded ${branch} to ${source.head}. The linked worktree is intact.`,
  ].join("\n")
}

function parseMainlineArgs(args: string[]) {
  const [action, path, flag] = args
  if (
    action !== "mainline" ||
    !path ||
    path.startsWith("-") ||
    args.length > 3 ||
    (flag !== undefined && flag !== "--apply")
  ) {
    throw new Error(`Usage: ${usage}`)
  }
  return { path, apply: flag === "--apply" }
}

export async function runWorktree(args: string[], cwd: string): Promise<string> {
  if (!args.length || (args.length === 1 && args[0] === "list")) {
    return (await listWorktrees(cwd)).map(describeWorktree).join("\n")
  }
  const { path, apply } = parseMainlineArgs(args)
  const [primary, ...linked] = await listWorktrees(cwd)
  const target = await realpath(resolve(cwd, path))
  const source = linked.find((tree) => tree.path === target)
  if (!primary || !source) throw new Error("Choose a linked checkout from swiz worktree list.")
  return mainline(primary, source, apply)
}

export const worktreeCommand: Command = {
  name: "worktree",
  description: "List existing Git worktrees or bring their commits into the primary checkout",
  usage,
  options: [
    { flags: "list", description: "Show the primary checkout and linked worktrees" },
    { flags: "mainline <path>", description: "Preview commits from a linked worktree" },
    {
      flags: "--apply",
      description: "Fast-forward the clean primary checkout on its default branch",
    },
  ],
  async run(args) {
    process.stdout.write(`${await runWorktree(args, process.cwd())}\n`)
  },
}
