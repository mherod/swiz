#!/usr/bin/env bun

// PreToolUse hook: Report dirty-worktree context during task updates.
// Task planning remains available even when the worktree exceeds the configured threshold.
// Threshold is configurable via `swiz settings set dirty-worktree-threshold <N>`.

import { git } from "../src/git-helpers.ts"
import { isGitRepoForHookPayload } from "../src/repository-capability.ts"
import type { SwizHookOutput, SwizToolHook } from "../src/SwizHook.ts"
import { preToolUseAllow, preToolUseAllowWithContext, runSwizHookAsMain } from "../src/SwizHook.ts"
import { type ToolHookInput, toolHookInputSchema } from "../src/schemas.ts"
import {
  DEFAULT_DIRTY_WORKTREE_THRESHOLD,
  readProjectSettings,
  resolveNumericSetting,
} from "../src/settings.ts"
import { getDefaultBranch, getGitStatusV2, isDefaultBranch } from "../src/utils/git-utils.ts"

/**
 * When on the default branch in a non-trunk-mode project, return advice
 * to move to a feature branch. Returns null when trunk mode is active or
 * when already on a feature branch.
 */
async function featureBranchHint(cwd: string): Promise<string | null> {
  const project = await readProjectSettings(cwd)
  if (project?.trunkMode) return null

  let currentBranch: string
  try {
    currentBranch = (await git(["branch", "--show-current"], cwd)).trim()
  } catch {
    return null
  }
  if (!currentBranch) return null

  let defaultBranch: string
  try {
    defaultBranch = await getDefaultBranch(cwd)
  } catch {
    return null
  }

  if (!isDefaultBranch(currentBranch, defaultBranch)) return null

  return (
    `You have local edits on '${defaultBranch}'. Check ownership and the project branch policy. ` +
    "If a feature branch is required, check existing work with `gh pr list --state open` and " +
    "declare the target branch and integration base before moving your changes."
  )
}

export async function evaluatePretooluseDirtyWorktreeGate(
  raw: Record<string, any>
): Promise<SwizHookOutput> {
  let input: ToolHookInput
  try {
    input = toolHookInputSchema.parse(raw)
  } catch {
    return {}
  }
  const cwd = input.cwd
  if (!cwd) return {}
  if (!(await isGitRepoForHookPayload(raw, cwd))) return {}

  const [gitStatus, threshold] = await Promise.all([
    getGitStatusV2(cwd),
    resolveNumericSetting(cwd, "dirtyWorktreeThreshold", DEFAULT_DIRTY_WORKTREE_THRESHOLD),
  ])
  if (!gitStatus) return {}

  if (gitStatus.total === 0) {
    return {}
  }

  if (gitStatus.total <= threshold) {
    const branchHint = await featureBranchHint(cwd)
    const msg = `Worktree has ${gitStatus.total} dirty file(s) (threshold: ${threshold})`
    return preToolUseAllow(branchHint ? `${msg}\n\n${branchHint}` : msg)
  }

  const context =
    `Worktree has ${gitStatus.total} dirty files (threshold: ${threshold}). ` +
    `Task planning remains available; consider creating a commit boundary after updating the plan.\n\n` +
    `To adjust: swiz settings set dirty-worktree-threshold <N>`
  return preToolUseAllowWithContext(context, context)
}

const pretooluseDirtyWorktreeGate: SwizToolHook = {
  name: "pretooluse-dirty-worktree-gate",
  event: "preToolUse",
  timeout: 5,
  cooldownSeconds: 60,

  async run(input) {
    return await evaluatePretooluseDirtyWorktreeGate(input as Record<string, any>)
  },
}

export default pretooluseDirtyWorktreeGate

if (import.meta.main) {
  await runSwizHookAsMain(pretooluseDirtyWorktreeGate)
}
