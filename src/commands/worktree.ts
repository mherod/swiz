import type { Command } from "../types.ts"
import {
  createMainlineInspector,
  type MainlineInspector,
} from "../utils/git-worktree-integration.ts"
import {
  checkCheckout,
  gitAt,
  listWorktrees,
  removalProblem,
  type Worktree,
} from "../utils/git-worktree-state.ts"
import {
  assertLinkedCheckout,
  assertNoNestedWorktrees,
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

function blocked(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason)
  return `blocked — ${message.split("\n", 1)[0] || "Could not verify the checkout."}`
}

async function mainlineStatus(
  inspect: MainlineInspector,
  source: Worktree,
  branch: string
): Promise<string> {
  const { ahead, behind, issue } = await inspect(source)
  if (ahead === 0) return `already mainlined into ${branch}`
  const counts = `${ahead} ahead, ${behind} behind ${branch}`
  const status = issue ? blocked(issue) : `ready (${behind ? "merge commit" : "fast-forward"})`
  return `${status}  ${counts}`
}

async function removalStatus(primary: Worktree, source: Worktree, trees: Worktree[]) {
  assertNoNestedWorktrees(source, trees)
  const issue = await removalProblem(primary, source)
  return issue ? blocked(issue) : "ready from the primary checkout"
}

async function listWithStatus(cwd: string): Promise<string> {
  const trees = await listWorktrees(cwd)
  const [primary, ...linked] = trees
  if (!primary) return ""
  const lines = [describeWorktree(primary, 0)]
  if (!linked.length) return lines[0]!
  const destination = destinationBranch(primary)
  const inspect = createMainlineInspector(primary)
  // Keep Git's order and bound concurrent probes even for a long inventory.
  for (const source of linked) {
    lines.push(describeWorktree(source, 1))
    try {
      const branch = await destination
      await assertLinkedCheckout(source)
      const [integration, removal] = await Promise.all([
        mainlineStatus(inspect, source, branch).catch(blocked),
        removalStatus(primary, source, trees).catch(blocked),
      ])
      lines.push(`  mainline  ${integration}`, `  remove    ${removal}`)
    } catch (error) {
      const issue = blocked(error)
      lines.push(`  mainline  ${issue}`, `  remove    ${issue}`)
    }
  }
  return lines.join("\n")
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
  const branch = await destinationBranch(primary)
  const range = `${primary.head}..${source.head}`
  const { ahead, behind, issue } = await createMainlineInspector(primary)(source, apply)
  const summary = [
    `Source  ${describeWorktree(source, 1)}`,
    `Target  ${describeWorktree(primary, 0)}`,
    `${ahead} ahead, ${behind} behind ${branch}.`,
  ]
  if (ahead === 0)
    return [
      ...summary,
      "All committed changes are already in the primary checkout.",
      (await checkCheckout(source)) ?? removalHint(source),
    ].join("\n")

  const review = `git -C ${quotePosixShellArg(primary.path)} log --reverse --oneline ${range}`
  const diverged = behind !== 0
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
    return listWithStatus(cwd)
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
    {
      flags: "list",
      description: "Show which worktrees can be mainlined or removed and why others are blocked",
    },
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
