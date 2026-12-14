import { realpath } from "node:fs/promises"
import { getCollaborationModePolicy } from "../collaboration-policy.ts"
import { findGitWorkTree, git } from "../git-helpers.ts"
import { settingsStore } from "../settings.ts"
import { getDefaultBranch } from "./git-utils.ts"
import { listWorktrees, type Worktree } from "./git-worktree-state.ts"
import { quotePosixShellArg } from "./shell-patterns.ts"

interface RecoveryInput {
  cwd?: string
  session_id?: string
  _effectiveSettings?: Record<string, unknown>
}

export type DetachedRecovery =
  | { kind: "inspect" | "branch" | "review" | "primary"; next: string }
  | { kind: "linked"; next: string; primary: Worktree; source: Worktree }

const inspect: DetachedRecovery = {
  kind: "inspect",
  next: "Check `swiz worktree list` and `swiz settings show --project` before moving HEAD.",
}

/** Supply the annotation so tag.gpgSign can stay enabled without opening an editor. */
export function rescueTagCommand(commit: string): string {
  const sha = commit.slice(0, 12)
  return `git tag rescue-${sha} ${commit} -m "Preserve detached work"`
}

async function primaryRecovery(
  primary: Worktree,
  trees: Worktree[],
  branch: string
): Promise<DetachedRecovery> {
  const owner = trees.find((tree) => tree.branch === branch)
  if (owner)
    return {
      kind: "primary",
      next: "Trunk is in another checkout. Run `swiz worktree list` and coordinate with its owner to free it, or use another free existing branch.",
    }
  const local = await git(
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    primary.path
  )
  if (!local || branch.startsWith("-")) return inspect
  return {
    kind: "primary",
    next: `Once clean and preserved, run \`git switch --no-guess ${quotePosixShellArg(branch)}\` and integrate any saved work on trunk.`,
  }
}

function requiresReview(mode: unknown): boolean {
  return (
    (mode === "team" || mode === "relaxed-collab") &&
    getCollaborationModePolicy(mode).requirePullRequest
  )
}

/** Read session overrides only when the hook belongs to this checkout, including subdirectories. */
async function checkoutOverrides(input: RecoveryInput, source: Worktree) {
  const cwd = input.cwd && findGitWorkTree(input.cwd)
  return cwd && (await realpath(cwd)) === source.path ? input._effectiveSettings : null
}

export async function recoveryPolicy(
  input: RecoveryInput,
  primary: Worktree,
  source: Worktree
): Promise<"trunk" | "review" | "branch" | "conflict"> {
  const [settings, local, injected] = await Promise.all([
    settingsStore.effective(primary.path, input.session_id),
    primary !== source ? settingsStore.readProject(source.path) : null,
    checkoutOverrides(input, source),
  ])
  const rules = [settings, local, injected]
  const strict = rules.some((rule) => rule?.strictNoDirectMain === true)
  const trunk = rules.some((rule) => rule?.trunkMode === true)
  const review = rules.some((rule) => requiresReview(rule?.collaborationMode))
  // The mainline command always checks the primary project's own policy.
  if (trunk && (strict || (!settings.trunkMode && review))) return "conflict"
  if (trunk) return "trunk"
  return strict || review ? "review" : "branch"
}

async function trunkRecovery(
  primary: Worktree,
  source: Worktree,
  trees: Worktree[]
): Promise<DetachedRecovery> {
  const branch = await getDefaultBranch(primary.path)
  if (primary === source) return await primaryRecovery(primary, trees, branch)
  if (primary.branch !== branch || primary.prunable || !primary.head)
    return {
      kind: "inspect",
      next: "Use `swiz worktree list` to locate the primary checkout. Verify it is on the default branch before integrating.",
    }
  return {
    kind: "linked",
    next: `Preview \`swiz worktree mainline ${quotePosixShellArg(source.path)}\` before integrating. Use /push from the primary checkout.`,
    primary,
    source,
  }
}

function isDetachedSource(source: Worktree | undefined, commit: string): source is Worktree {
  return source?.detached === true && !source.prunable && source.head === commit
}

/** A linked checkout may lack the primary project's settings. */
export async function detachedRecovery(
  path: string,
  commit: string,
  input: RecoveryInput,
  trees?: Worktree[]
): Promise<DetachedRecovery> {
  try {
    const inventory = trees ?? (await listWorktrees(path))
    const primary = inventory[0]
    const root = await realpath(path)
    const source = inventory.find((tree) => tree.path === root)
    if (!primary || primary.bare || !isDetachedSource(source, commit)) return inspect

    const kind = await recoveryPolicy(input, primary, source)
    if (kind === "conflict") return inspect
    if (kind === "trunk") return await trunkRecovery(primary, source, inventory)
    return {
      kind,
      next:
        kind === "review"
          ? "Confirm the target and base, attach your work to a feature branch, then use /push and open or update a PR."
          : "For new work, attach HEAD to a permitted branch before committing. Use /push from that branch.",
    }
  } catch {
    return inspect
  }
}
