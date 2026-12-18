#!/usr/bin/env bun

/**
 * PreToolUse hook: Require project opt-in for new Git worktrees and verify removals.
 * In trunk mode, only verified existing refs qualify after opt-in.
 * Removal safety is independent of the creation and branch policies.
 *
 * Dual-mode: SwizToolHook + runSwizHookAsMain.
 */

import { resolve } from "node:path"
import { findNonCanonicalGitInvocation } from "../src/command-utils.ts"
import { resolveShellCwd } from "../src/cwd.ts"
import {
  preToolUseDenyWithSystemMessage,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizToolHook,
} from "../src/SwizHook.ts"
import { type ToolHookInput, toolHookInputSchema } from "../src/schemas.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import {
  checkWorktreeRequests,
  type TrunkModeWorktreeCreationRuntime,
  type WorktreeRequest,
} from "../src/utils/git-worktree-policy.ts"
import { checkoutPath } from "../src/utils/git-worktree-target.ts"
import { splitHeredocBodies } from "../src/utils/shell-heredocs.ts"
import {
  type CodexExecCommand,
  extractCodexExecInvocations,
  isReadOnlyInspectionCommand,
  type ParsedGitInvocationTokens,
  parseGitInvocationTokens,
  splitShellSegments,
  tokenizeShellSegmentWithSpans,
} from "../src/utils/shell-patterns.ts"

export type { TrunkModeWorktreeCreationRuntime } from "../src/utils/git-worktree-policy.ts"

export interface TrunkModeWorktreeCreationOptions {
  runtime?: Partial<TrunkModeWorktreeCreationRuntime>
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

function worktreeInvocation(segment: string) {
  // Normalize command matching, but never use a normalized filename to authorize deletion.
  const original = parseGitInvocationTokens(segment)
  if (original?.subcommand === "worktree" && original.args[0] === "remove") return original
  const normalized = segment.normalize("NFKC")
  const invocation = normalized === segment ? original : parseGitInvocationTokens(normalized)
  return invocation?.subcommand === "worktree" ? invocation : null
}

// Extend the shell wrapper gate to commands nested in functions.exec.
// Reject these forms before probing Git with unverified arguments.
function wrappedWorktreeChange(segment: string): ParsedGitInvocationTokens | null {
  if (!segment.replace(/['"\\]/g, "").includes("worktree")) return null
  const wrapper = findNonCanonicalGitInvocation(segment)
  if (!wrapper) return null
  const body =
    wrapper.kind === "nested-shell" || wrapper.kind === "shell-substitution"
      ? wrapper.invocation
      : segment
  for (const part of splitShellSegments(body)) {
    const git = tokenizeShellSegmentWithSpans(part).find(({ value }) =>
      /(?:^|[({/])git$/.test(value)
    )
    if (!git) continue
    const invocation = worktreeInvocation(`git${part.slice(git.end)}`)
    if (invocation && ["add", "remove"].includes(invocation.args[0] ?? "")) return invocation
  }
  return null
}

function removalCaller(input: ToolHookInput, workdir: CodexExecCommand["workdir"]) {
  if (workdir === null) return null
  const { cwd, sessionCwd, source } = resolveShellCwd(input)
  const raw = source === "tool_input.workdir" ? input.tool_input?.workdir : input.tool_input?.cwd
  const base = typeof raw === "string" && raw.trim() ? checkoutPath(sessionCwd, raw) : cwd
  return workdir ? checkoutPath(base, workdir) : base
}

function worktreeRequest(
  input: ToolHookInput,
  workdir: CodexExecCommand["workdir"],
  segment: string
): WorktreeRequest | null {
  const invocation = worktreeInvocation(segment)
  if (!invocation) {
    const wrapped = wrappedWorktreeChange(segment)
    return wrapped ? { invocation: wrapped, cwd: null, wrapped: true } : null
  }
  if (invocation.args[0] === "remove") return { invocation, cwd: removalCaller(input, workdir) }
  if (invocation.args[0] !== "add") return null
  const { cwd } = resolveShellCwd(input)
  return { invocation, cwd: workdir === null ? null : resolve(cwd, workdir ?? ".") }
}

function* worktreeRequests(input: ToolHookInput): Generator<WorktreeRequest> {
  const earlier: string[] = []
  for (const { command, workdir } of shellCommands(input)) {
    const shell = splitHeredocBodies(command).command
    for (const segment of splitShellSegments(shell)) {
      const request = worktreeRequest(input, workdir, segment)
      if (request?.invocation.args[0] === "remove") {
        yield {
          ...request,
          earlierWrite: earlier.some((part) => !isReadOnlyInspectionCommand(part)),
        }
        continue
      }
      if (request) yield request
      earlier.push(segment)
    }
  }
}

export async function evaluatePretooluseTrunkModeWorktreeCreation(
  input: unknown,
  options: TrunkModeWorktreeCreationOptions = {}
): Promise<SwizHookOutput> {
  const requests = [...worktreeRequests(toolHookInputSchema.parse(input))]
  const denial = await checkWorktreeRequests(requests, options.runtime)
  return denial ? preToolUseDenyWithSystemMessage(denial.reason, denial.summary) : {}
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
