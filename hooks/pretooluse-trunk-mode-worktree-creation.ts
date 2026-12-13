#!/usr/bin/env bun

/**
 * PreToolUse hook: Require project opt-in for new Git worktrees.
 * In trunk mode, only verified existing refs qualify after opt-in.
 * Read-only and cleanup worktree commands remain available.
 *
 * Dual-mode: SwizToolHook + runSwizHookAsMain.
 */

import { resolve } from "node:path"
import { resolveShellCwd } from "../src/cwd.ts"
import {
  preToolUseDenyWithSystemMessage,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizToolHook,
} from "../src/SwizHook.ts"
import { type ToolHookInput, toolHookInputSchema } from "../src/schemas.ts"
import { type ProjectSwizSettings, readProjectSettings } from "../src/settings.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import {
  gitCheckoutRefExists,
  resolveGitRepository,
  worktreeCheckoutRef,
} from "../src/utils/git-checkout.ts"
import { splitHeredocBodies } from "../src/utils/shell-heredocs.ts"
import {
  type CodexExecCommand,
  extractCodexExecInvocations,
  type ParsedGitInvocationTokens,
  parseGitInvocationTokens,
  splitShellSegments,
} from "../src/utils/shell-patterns.ts"
import {
  denyDisabledWorktreeCreation,
  trunkModeGuidance,
} from "../src/utils/trunk-mode-guidance.ts"

export interface TrunkModeWorktreeCreationRuntime {
  readProjectSettings(cwd: string): Promise<ProjectSwizSettings | null>
  resolveRepository: typeof resolveGitRepository
  refExists: typeof gitCheckoutRefExists
}

export interface TrunkModeWorktreeCreationOptions {
  runtime?: Partial<TrunkModeWorktreeCreationRuntime>
}

const defaultRuntime: TrunkModeWorktreeCreationRuntime = {
  readProjectSettings: (cwd) => readProjectSettings(cwd, { strict: true }),
  resolveRepository: resolveGitRepository,
  refExists: gitCheckoutRefExists,
}

function shellCommands(input: ToolHookInput): CodexExecCommand[] {
  const name = input.tool_name ?? ""
  const tool = input.tool_input
  if (!tool) return []
  if (name === "exec" || name === "functions.exec") {
    const code = tool.code ?? tool.input
    return typeof code === "string" ? extractCodexExecInvocations(code) : []
  }
  const command = tool.cmd ?? tool.command
  return isShellTool(name) && typeof command === "string" ? [{ command }] : []
}

function* creationRequests(input: ToolHookInput) {
  const { cwd } = resolveShellCwd(input)
  for (const { command, workdir } of shellCommands(input)) {
    const shell = splitHeredocBodies(command).command.normalize("NFKC")
    for (const segment of splitShellSegments(shell)) {
      const invocation = parseGitInvocationTokens(segment)
      if (invocation?.subcommand === "worktree" && invocation.args[0] === "add") {
        yield { invocation, cwd: workdir === null ? null : resolve(cwd, workdir ?? ".") }
      }
    }
  }
}

function denyTrunkWorktreeCreation(project: ProjectSwizSettings): SwizHookOutput {
  const guidance = trunkModeGuidance(project.defaultBranch, project.allowWorktrees)
  return preToolUseDenyWithSystemMessage(
    `Trunk mode requires an explicit, verified existing ref; no git worktree was created.\n\n` +
      guidance.workflow +
      `\n\n` +
      `Run these commands in the target repository (preserve any git -C options). ` +
      `Branch creation/reset, forced worktrees and implicit ref guessing remain blocked.`,
    guidance.summary
  )
}

async function checkCreation(
  invocation: ParsedGitInvocationTokens,
  cwd: string,
  runtime: TrunkModeWorktreeCreationRuntime
): Promise<SwizHookOutput | null> {
  const target = await runtime.resolveRepository(invocation, cwd)
  const project = target ? await runtime.readProjectSettings(target) : null
  if (!project?.allowWorktrees) return denyDisabledWorktreeCreation()
  if (!project.trunkMode) return null
  const ref = worktreeCheckoutRef(invocation.args.slice(1))
  if (ref && (await runtime.refExists(invocation, cwd, ref))) return null
  return denyTrunkWorktreeCreation(project)
}

export async function evaluatePretooluseTrunkModeWorktreeCreation(
  input: unknown,
  options: TrunkModeWorktreeCreationOptions = {}
): Promise<SwizHookOutput> {
  const runtime = { ...defaultRuntime, ...options.runtime }
  const request = toolHookInputSchema.parse(input)
  for (const { invocation, cwd } of creationRequests(request)) {
    if (cwd === null) return denyDisabledWorktreeCreation()
    const denial = await checkCreation(invocation, cwd, runtime)
    if (denial) return denial
  }
  return {}
}

const pretooluseTrunkModeWorktreeCreation: SwizToolHook = {
  name: "pretooluse-trunk-mode-worktree-creation",
  event: "preToolUse",
  timeout: 5,
  run(input) {
    return evaluatePretooluseTrunkModeWorktreeCreation(input)
  },
}

export default pretooluseTrunkModeWorktreeCreation

if (import.meta.main) {
  await runSwizHookAsMain(pretooluseTrunkModeWorktreeCreation)
}
