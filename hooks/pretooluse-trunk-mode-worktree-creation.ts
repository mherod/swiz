#!/usr/bin/env bun

/**
 * PreToolUse hook: Require project opt-in for new Git worktrees and verify removals.
 * In trunk mode, only verified existing refs qualify after opt-in.
 * Removal safety is independent of the creation and branch policies.
 *
 * Dual-mode: SwizToolHook + runSwizHookAsMain.
 */

import { realpath } from "node:fs/promises"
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
import { type ProjectSwizSettings, readProjectSettings } from "../src/settings.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import {
  gitCheckoutRefExists,
  resolveGitRepository,
  worktreeCheckoutRef,
} from "../src/utils/git-checkout.ts"
import { checkoutPath, inspectWorktreeRemoval } from "../src/utils/git-worktree-target.ts"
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

interface WorktreeRequest {
  invocation: ParsedGitInvocationTokens
  cwd: string | null
  earlierWrite?: boolean
  wrapped?: boolean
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

function denyRemoval(reason: string): SwizHookOutput {
  return preToolUseDenyWithSystemMessage(
    `${reason}\nPreview cleanup from the primary checkout with swiz worktree remove <path>.`,
    `Git worktree removal blocked. ${reason}`
  )
}

function literalPath(value: string): boolean {
  return !/^[~=]|[$`*?[{}]/.test(value)
}

/** Resolve -C relative to the previous working directory, including subdirectories. */
async function removalDirectory(cwd: string, globals: string[]): Promise<string | null> {
  let directory = await realpath(cwd)
  for (let i = 0; i < globals.length; i++) {
    const arg = globals[i]!
    if (arg === "-C") {
      const dir = globals[++i]
      if (dir === undefined || !literalPath(dir)) return null
      directory = await realpath(checkoutPath(directory, dir))
    } else if (arg === "-c") {
      // Never forward command-supplied configuration to a pre-execution Git probe.
      if (!/^(?:advice|color|pager)\./i.test(globals[++i] ?? "")) return null
    } else if (!["--no-pager", "-P", "--no-optional-locks", "--no-replace-objects"].includes(arg)) {
      return null
    }
  }
  return directory
}

function removalArgument(args: string[]): string | null {
  let index = args[0] === "--no-force" ? 1 : 0
  const positional = args[index] === "--"
  if (positional) index++
  const path = args[index]
  if (!path || index + 1 !== args.length || (!positional && path.startsWith("-"))) return null
  return literalPath(path) ? path : null
}

async function checkRemoval({ invocation, cwd, earlierWrite }: WorktreeRequest) {
  const args = invocation.args.slice(1)
  if (args.length === 1 && ["-h", "--help"].includes(args[0]!)) return null
  if (earlierWrite)
    return denyRemoval(
      "Run git worktree remove separately so Swiz can check the checkout after earlier commands finish."
    )
  const path = removalArgument(args)
  if (!path) return denyRemoval("Use one literal linked checkout path without --force or -f.")
  if (!cwd) return denyRemoval("Cannot verify the command's working directory.")
  try {
    const directory = await removalDirectory(cwd, invocation.globalArgs)
    if (!directory)
      return denyRemoval("Cannot verify the repository. Use a literal git -C directory.")
    await inspectWorktreeRemoval(directory, path, { gitCaller: cwd })
    return null
  } catch (error) {
    return denyRemoval(
      error instanceof Error ? error.message : "Could not verify the linked checkout."
    )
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

async function checkRequests(
  requests: WorktreeRequest[],
  runtime: TrunkModeWorktreeCreationRuntime
) {
  for (const request of requests) {
    const { invocation, cwd } = request
    if (request.wrapped)
      return preToolUseDenyWithSystemMessage(
        "Invoke git directly without a wrapper or environment prefix so Swiz can verify the worktree.",
        "Cannot verify a wrapped Git worktree change."
      )
    const denial =
      invocation.args[0] === "remove"
        ? await checkRemoval(request)
        : cwd === null
          ? denyDisabledWorktreeCreation()
          : await checkCreation(invocation, cwd, runtime)
    if (denial) return denial
  }
  return {}
}

export async function evaluatePretooluseTrunkModeWorktreeCreation(
  input: unknown,
  options: TrunkModeWorktreeCreationOptions = {}
): Promise<SwizHookOutput> {
  const requests = [...worktreeRequests(toolHookInputSchema.parse(input))]
  const checks = checkRequests(requests, { ...defaultRuntime, ...options.runtime })
  if (!requests.some(({ invocation }) => invocation.args[0] === "remove")) return await checks

  // Return a denial before the dispatcher drops a timed-out hook's result.
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<SwizHookOutput>((done) => {
    timer = setTimeout(() => done(denyRemoval("Worktree safety checks timed out.")), 4_000)
  })
  return await Promise.race([checks, timeout]).finally(() => clearTimeout(timer))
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
