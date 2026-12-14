import { getCollaborationModePolicy } from "../collaboration-policy.ts"
import { getGitClient } from "../git/client.ts"
import { settingsStore } from "../settings.ts"
import type { Command } from "../types.ts"
import { checkCheckout, gitAt, listWorktrees, type Worktree } from "../utils/git-worktree-state.ts"
import {
  destinationBranch,
  inspectWorktreeRemoval,
  selectCheckouts,
} from "../utils/git-worktree-target.ts"
import { quotePosixShellArg } from "../utils/shell-patterns.ts"

const usage =
  "swiz worktree list | swiz worktree mainline <path> [--apply] | swiz worktree remove <path> [--apply]"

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

async function removeLinked(cwd: string, target: string, apply: boolean): Promise<string> {
  const { primary, source, branch, issue } = await inspectWorktreeRemoval(cwd, target, {
    preview: !apply,
  })
  const path = quotePosixShellArg(source.path)
  if (!apply) {
    return [
      `Source  ${describeWorktree(source, 1)}`,
      `Target  ${describeWorktree(primary, 0)}`,
      issue ??
        `This checkout is clean and ${branch} contains its commits. Removal deletes Git-ignored files, including generated outputs and verified local copies.\n` +
          `From the primary checkout, run swiz worktree remove ${path} --apply`,
    ].join("\n")
  }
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
  if (action === "remove") return removeLinked(cwd, path, apply)
  const { primary, source } = await selectCheckouts(cwd, path, "mainline")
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
      description:
        "Preview removal of a clean, merged checkout. Checks ignored local files against the primary checkout and keeps the branch.",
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
