#!/usr/bin/env bun

/**
 * PreToolUse hook: Native worktree creation requires project opt-in.
 * Trunk mode also prohibits tools that implicitly create branches.
 *
 * Dual-mode: SwizToolHook + runSwizHookAsMain.
 */

import { findGitWorkTree } from "../src/git-helpers.ts"
import {
  preToolUseDenyWithSystemMessage,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizToolHook,
} from "../src/SwizHook.ts"
import { type ToolHookInput, toolHookInputSchema } from "../src/schemas.ts"
import { readProjectSettings } from "../src/settings.ts"
import {
  denyDisabledWorktreeCreation,
  trunkModeGuidance,
} from "../src/utils/trunk-mode-guidance.ts"

function worktreeTool({ tool_name, tool_input }: ToolHookInput): string | null {
  if (tool_name === "EnterWorktree") return tool_name
  if ((tool_name === "Agent" || tool_name === "Task") && tool_input?.isolation === "worktree")
    return "Worktree isolation"
  return null
}

export async function evaluatePretooluseTrunkModeWorktree(input: unknown): Promise<SwizHookOutput> {
  const hookInput = toolHookInputSchema.parse(input)
  const tool = worktreeTool(hookInput)
  if (!tool) return {}

  const cwd: string = hookInput.cwd ?? process.cwd()
  const project = await readProjectSettings(findGitWorkTree(cwd) ?? cwd, { strict: true })
  if (!project?.allowWorktrees) return denyDisabledWorktreeCreation()
  if (!project.trunkMode) return {}
  const guidance = trunkModeGuidance(project.defaultBranch, project.allowWorktrees)

  return preToolUseDenyWithSystemMessage(
    `Trunk mode kept work in the current working directory; no git worktree was entered.\n\n` +
      guidance.workflow +
      `\n\n` +
      `${tool} remains blocked because it creates a branch implicitly.`,
    guidance.summary
  )
}

const pretooluseTrunkModeWorktree: SwizToolHook = {
  name: "pretooluse-trunk-mode-worktree",
  event: "preToolUse",
  matcher: "EnterWorktree|Agent|Task",
  timeout: 5,
  run(input) {
    return evaluatePretooluseTrunkModeWorktree(input)
  },
}

export default pretooluseTrunkModeWorktree

if (import.meta.main) {
  await runSwizHookAsMain(pretooluseTrunkModeWorktree)
}
