import { preToolUseDenyWithSystemMessage, type SwizHookOutput } from "../SwizHook.ts"
import { quotePosixShellArg } from "./shell-patterns.ts"

const worktreeRecovery =
  "Run `git worktree list` to locate the primary checkout and existing worktrees. " +
  "Use `git -C <path> status` to check for local changes. " +
  "Preview committed changes with `swiz worktree mainline <path>` before integrating them. " +
  "After integration, check whether the checkout can be removed with `swiz worktree remove <path>`."

export function disabledWorktreeGuidance(): { reason: string; summary: string } {
  const summary = "New Git worktrees are disabled for this project. Use the current checkout."
  return {
    summary,
    reason:
      `${summary}\n\n${worktreeRecovery}\n\n` +
      "Use the target repository for these checks, preserving any git -C options. " +
      "Creating a worktree requires the project's explicit allow-worktrees opt-in.",
  }
}

export function denyDisabledWorktreeCreation(): SwizHookOutput {
  const { reason, summary } = disabledWorktreeGuidance()
  return preToolUseDenyWithSystemMessage(reason, summary)
}

/** Keep the visible summary and full denial aligned across trunk-mode gates. */
export function trunkModeGuidance(
  defaultBranch?: string,
  allowWorktrees = false
): { summary: string; workflow: string } {
  const branch = defaultBranch || "<default-branch>"
  const branchArg = defaultBranch ? quotePosixShellArg(defaultBranch) : branch
  const resolveBranch = defaultBranch
    ? ""
    : `Resolve <default-branch> from project settings or origin/HEAD first.\n`
  return {
    summary:
      `Trunk mode: implement, verify, commit and push new work directly on ${defaultBranch || "the default branch"}. ` +
      `Do not create a branch or PR. Existing branches/worktrees are for recovery or existing PR work.`,
    workflow:
      resolveBranch +
      `New work: use the default branch (\`${branch}\`) in the primary checkout. ` +
      `Preserve unrelated or peer work before switching; do not carry it onto another branch.\n` +
      `  git switch ${branchArg}\n` +
      `Verify the change and use /commit on \`${branch}\`. Use /push to confirm tracking and authorization.\n` +
      `For a verified origin, use swiz push-wait origin ${branchArg} during cooldown or git push origin ${branchArg} when direct pushes are permitted.\n` +
      `Do not create a feature branch or a new PR.\n\n` +
      `Existing work only: reuse a verified branch for recovery or to finish an existing PR:\n` +
      `  git switch <existing-branch>\n` +
      (allowWorktrees ? `  git worktree add <path> <existing-branch>\n` : `${worktreeRecovery}\n`) +
      `For an existing PR, update its branch and PR to resolve any requested changes. Use /pr-qa-and-merge for an authorized merge, then resume trunk work on \`${branch}\`.\n` +
      (allowWorktrees
        ? `For review of a remote PR branch, fetch it as a local branch, then add the worktree on it:\n` +
          `  git fetch origin <existing-PR-branch>:<existing-PR-branch>\n` +
          `  git worktree add <path> <existing-PR-branch>\n`
        : "") +
      `Worktrees must stay on a branch unless a clean detached linked checkout is verified as integrated and delivered on trunk. ` +
      `Preserve detached commits with a local tag before switching. Preview integration with \`swiz worktree mainline <path>\`. ` +
      `Keep Git's dirty-checkout and ownership checks intact.`,
  }
}
