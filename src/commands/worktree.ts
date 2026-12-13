import { readdir, realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { getCollaborationModePolicy } from "../collaboration-policy.ts"
import { getGitClient } from "../git/client.ts"
import { isPathInsideRoot } from "../session-edit-identity.ts"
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

const usage =
  "swiz worktree list | swiz worktree mainline <path> [--apply] | swiz worktree remove <path> [--apply]"

async function gitAt(path: string, ...args: string[]): Promise<string> {
  const result = await getGitClient().run(["-C", path, ...args])
  if (result.exitCode !== 0)
    throw new Error(result.stderr.trim() || result.stdout.trim() || `Git failed in ${path}`)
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

async function checkCheckout(tree: Worktree, removing = false): Promise<string | null> {
  const gitDir = await gitAt(tree.path, "rev-parse", "--absolute-git-dir")
  const files = await readdir(gitDir.trimEnd())
  if (files.some((file) => operationMarkers.has(file) || (removing && file.endsWith(".lock"))))
    return `Finish the Git operation in progress in ${tree.path} first.`
  const status = await gitAt(
    tree.path,
    "--no-optional-locks",
    ...(removing ? ["--no-replace-objects", "-c", "core.fsmonitor=false"] : []),
    "status",
    "--porcelain",
    ...(removing ? ["--ignored=matching", "--untracked-files=normal"] : ["--untracked-files=all"]),
    "--ignore-submodules=none"
  )
  if (status.startsWith("!! "))
    return `Preserve ignored files in ${tree.path} first. Removal would delete ${status.slice(3).split("\n")[0]}.`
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

function parentPaths(path: string): string[] {
  const parents: string[] = []
  for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1))
    parents.push(path.slice(0, end))
  return parents
}

// An ort merge can overwrite ignored files even with --no-overwrite-ignore.
// Check the actual merged tree, including file/directory replacements.
async function localCollision(primary: Worktree, tree: string): Promise<string | null> {
  const additions = await gitAt(
    primary.path,
    "diff-tree",
    "-r",
    "--no-renames",
    "--diff-filter=A",
    "--name-only",
    "-z",
    primary.head,
    tree
  )
  if (!additions) return null
  const ignoreCase = await gitAt(
    primary.path,
    "config",
    "--bool",
    "--default=false",
    "--get",
    "core.ignorecase"
  )
  const fold = (path: string) => (ignoreCase.trim() === "true" ? path.toLowerCase() : path)
  const paths = additions.split("\0").filter(Boolean).map(fold)
  const incoming = new Set(paths)
  const directories = new Set(paths.flatMap(parentPaths))
  // Include ignored files, but avoid walking unrelated directories such as node_modules.
  // Fall back to an unrestricted scan if a large merge might exceed the command line limit.
  const roots = new Set(paths.map((path) => `:(literal,icase)${path.split("/", 1)[0]}`))
  const scope = roots.size <= 100 ? [...roots] : []
  const local = await gitAt(primary.path, "ls-files", "--others", "-z", "--", ...scope)
  return (
    local.split("\0").find((file) => {
      const path = fold(file.replace(/\/$/, ""))
      return (
        incoming.has(path) ||
        directories.has(path) ||
        parentPaths(path).some((dir) => incoming.has(dir))
      )
    }) ?? null
  )
}

/** Use Git's real three-way merge without touching either index, checkout or branch. */
async function mergeProblem(
  primary: Worktree,
  source: Worktree,
  apply: boolean
): Promise<string | null> {
  const result = await getGitClient().run([
    "-C",
    primary.path,
    "merge-tree",
    "--write-tree",
    apply ? "--no-messages" : "--quiet",
    primary.head,
    source.head,
  ])
  if (result.exitCode === 1) {
    return (
      "Merge conflicts prevent mainlining. Inspect the conflicting paths with\n" +
      `git -C ${quotePosixShellArg(primary.path)} merge-tree --write-tree --name-only ${primary.head} ${source.head}`
    )
  }
  if (result.exitCode !== 0)
    return `Git could not check the merge. ${result.stderr.trim() || "Check git merge-tree support."}`
  if (apply) {
    const tree = result.stdout.trim()
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)) return "Git did not return a merged tree."
    const collision = await localCollision(primary, tree)
    if (collision) return `Preserve the local file ${collision} in ${primary.path} before merging.`
  }
  return null
}

async function assertUnchanged(primary: Worktree, source: Worktree, branch: string): Promise<void> {
  const [ref, primaryProblem, sourceProblem] = await Promise.all([
    gitAt(primary.path, "symbolic-ref", "HEAD"),
    checkCheckout(primary),
    checkCheckout(source),
  ])
  if (ref.trim() !== `refs/heads/${branch}`)
    throw new Error("Primary branch changed. Preview again.")
  const problem = primaryProblem ?? sourceProblem
  if (problem) throw new Error(problem)
}

async function applyIntegration(
  primary: Worktree,
  source: Worktree,
  branch: string,
  diverged: boolean
): Promise<string> {
  // Check the same tips again after the merge analysis and merge the exact source commit.
  await assertUnchanged(primary, source, branch)
  const options = diverged
    ? [
        "--no-ff",
        "--commit",
        "--no-edit",
        "--strategy=ort",
        "-m",
        `Merge worktree ${source.branch ?? source.head.slice(0, 12)} into ${branch}`,
      ]
    : ["--ff-only"]
  await gitAt(
    primary.path,
    "merge",
    ...options,
    "--no-squash",
    "--no-autostash",
    "--no-overwrite-ignore",
    source.head
  )
  const result = await gitAt(primary.path, "rev-list", "--parents", "-1", "HEAD")
  const [head, ...parents] = result.trim().split(" ")
  if (diverged ? parents.join(" ") !== `${primary.head} ${source.head}` : head !== source.head)
    throw new Error("Unexpected HEAD after merge. Inspect the primary checkout.")
  return diverged
    ? `Merged ${source.head} into ${branch} at ${head}.`
    : `Fast-forwarded ${branch} to ${head}.`
}

function applyHint(source: Worktree, diverged: boolean): string {
  const action = diverged ? "create a merge commit" : "fast-forward the primary checkout"
  return `To ${action}, run swiz worktree mainline ${quotePosixShellArg(source.path)} --apply`
}

function removalHint(source: Worktree): string {
  return `Preview cleanup with swiz worktree remove ${quotePosixShellArg(source.path)}`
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
    return [
      ...summary,
      "All committed changes are already in the primary checkout.",
      sourceProblem ?? removalHint(source),
    ].join("\n")

  const review = `git -C ${quotePosixShellArg(primary.path)} log --reverse --oneline ${range}`
  const diverged = behind !== 0
  const issue =
    [primaryProblem, sourceProblem, policyProblem].find(Boolean) ??
    (diverged ? await mergeProblem(primary, source, apply) : null)
  if (issue && apply) throw new Error(`${issue}\n${review}`)
  if (!apply) {
    const commits = await gitAt(primary.path, "log", "--oneline", "--no-decorate", "-10", range)
    return [...summary, commits.trimEnd(), review, issue ?? applyHint(source, diverged)].join("\n")
  }

  const result = await applyIntegration(primary, source, branch, diverged)
  return [...summary, `${result} The linked worktree is intact.`, removalHint(source)].join("\n")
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

async function removalProblem(primary: Worktree, source: Worktree): Promise<string | null> {
  if (source.locked) return `The linked checkout at ${source.path} is locked.`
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
    return `The linked checkout has unmerged commits. Preview them with swiz worktree mainline ${quotePosixShellArg(source.path)}.`
  if (ancestry.exitCode !== 0)
    throw new Error(`Could not verify the linked commit's ancestry. ${ancestry.stderr.trim()}`)

  const missing = await unreferencedCommit(source)
  if (missing)
    return `Removal would discard the worktree reflog for unreferenced commit ${missing}. Preserve it on a branch or tag first.`

  // Status and even unforced removal can miss tracked edits hidden by index flags.
  const entries = await gitAt(source.path, "ls-files", "-v", "-z")
  if (entries.split("\0").some((entry) => /^[a-zS] /.test(entry)))
    return "Cannot verify local changes hidden by assume-unchanged or skip-worktree flags."
  return checkCheckout(source, true)
}

async function selectCheckouts(cwd: string, target: string, removing: boolean) {
  const trees = await listWorktrees(cwd)
  const [primary, ...linked] = trees
  const source = linked.find((tree) => tree.path === target)
  if (!primary || !source) throw new Error("Choose a linked checkout from swiz worktree list.")
  if (removing) {
    const nested = trees.find((tree) => isPathInsideRoot(source.path, tree.path))
    if (nested)
      throw new Error(`Cannot remove a checkout containing another worktree at ${nested.path}.`)
  }
  return { primary, source }
}

async function assertRemovalTarget(primary: Worktree, source: Worktree): Promise<void> {
  // Re-read Git's registry after the history and filesystem checks. A new commit
  // on a detached HEAD could otherwise be lost even if the checkout is clean.
  const { primary: current, source: target } = await selectCheckouts(
    primary.path,
    source.path,
    true
  )
  if (
    current.path !== primary.path ||
    current.branch !== primary.branch ||
    current.head !== primary.head
  )
    throw new Error("The primary checkout changed. Preview removal again.")
  if (
    target.head !== source.head ||
    target.branch !== source.branch ||
    target.locked ||
    target.prunable
  )
    throw new Error("The linked checkout changed. Preview removal again.")
}

async function removeLinked(
  primary: Worktree,
  source: Worktree,
  cwd: string,
  apply: boolean
): Promise<string> {
  const branch = await destinationBranch(primary, source)
  const issue = await removalProblem(primary, source)
  const path = quotePosixShellArg(source.path)
  if (!apply) {
    return [
      `Source  ${describeWorktree(source, 1)}`,
      `Target  ${describeWorktree(primary, 0)}`,
      issue ??
        `This checkout is clean and ${branch} contains its commits.\n` +
          `From the primary checkout, run swiz worktree remove ${path} --apply`,
    ].join("\n")
  }
  if (issue) throw new Error(issue)
  const here = await realpath(cwd)
  if (here === source.path || isPathInsideRoot(source.path, here))
    throw new Error(
      `Run removal from outside the linked checkout, for example from ${primary.path}.`
    )
  await assertRemovalTarget(primary, source)
  await gitAt(primary.path, "worktree", "remove", "--", source.path)
  if ((await listWorktrees(primary.path)).some((tree) => tree.path === source.path))
    throw new Error(`Git still lists ${path}. Inspect the checkout before retrying.`)
  const retained = source.branch ? ` Kept branch ${source.branch}.` : ""
  return `Removed linked checkout ${path}.${retained}`
}

function parseWorktreeArgs(args: string[]) {
  const [action, path, flag] = args
  if (
    (action !== "mainline" && action !== "remove") ||
    !path ||
    path.startsWith("-") ||
    args.length > 3 ||
    (flag !== undefined && flag !== "--apply")
  ) {
    throw new Error(`Usage: ${usage}`)
  }
  return { action, path, apply: flag === "--apply" }
}

export async function runWorktree(args: string[], cwd: string): Promise<string> {
  if (!args.length || (args.length === 1 && args[0] === "list")) {
    return (await listWorktrees(cwd)).map(describeWorktree).join("\n")
  }
  const { action, path, apply } = parseWorktreeArgs(args)
  const target = await realpath(resolve(cwd, path))
  const { primary, source } = await selectCheckouts(cwd, target, action === "remove")
  if (action === "remove") return removeLinked(primary, source, cwd, apply)
  return mainline(primary, source, apply)
}

export const worktreeCommand: Command = {
  name: "worktree",
  description: "List Git worktrees, integrate their commits or remove a merged checkout",
  usage,
  options: [
    { flags: "list", description: "Show the primary checkout and linked worktrees" },
    {
      flags: "mainline <path>",
      description: "Preview a fast-forward or conflict-free merge into the primary checkout",
    },
    {
      flags: "remove <path>",
      description: "Preview removal of a clean, merged checkout while keeping its branch",
    },
    {
      flags: "--apply",
      description: "Recheck and perform the requested integration or removal",
    },
  ],
  async run(args) {
    process.stdout.write(`${await runWorktree(args, process.cwd())}\n`)
  },
}
