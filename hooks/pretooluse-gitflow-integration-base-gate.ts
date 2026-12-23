#!/usr/bin/env bun

/**
 * PreToolUse hook: Protect git-flow integration base selection.
 * When a repository uses git-flow (has origin/dev or origin/develop),
 * block creating feature branches from main or syncing with main for ordinary feature work.
 * Allow explicit hotfix, release, backport, and production workflows.
 *
 * Dual-mode: SwizToolHook + runSwizHookAsMain.
 */

import {
  preToolUseAllow,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizToolHook,
} from "../src/SwizHook.ts"
import { type ToolHookInput, toolHookInputSchema } from "../src/schemas.ts"
import { readProjectSettings } from "../src/settings.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import { gitCheckoutRefExists } from "../src/utils/git-checkout.ts"
import { gitInvocationDirectory } from "../src/utils/git-invocation.ts"
import { collectGitBranchChanges, gitBranchChange } from "../src/utils/git-utils.ts"
import { streamJsonlLines } from "../src/utils/jsonl.ts"
import {
  type ParsedGitInvocationTokens,
  parseGitInvocationTokens,
  splitShellSegments,
} from "../src/utils/shell-patterns.ts"

// Keywords that indicate hotfix, release, or production workflows
const HOTFIX_RELEASE_KEYWORDS_RE =
  /\b(?:hotfix|release|production|backport|emergency|critical|patch)\b/i

export async function detectIntegrationBase(cwd: string): Promise<string | null> {
  // Explicit project policy takes precedence over an old remote-tracking dev ref.
  if ((await readProjectSettings(cwd))?.trunkMode) return null
  for (const branch of ["dev", "develop"]) {
    const ref = `refs/remotes/origin/${branch}`
    if (
      (await Bun.file(`${cwd}/.git/${ref}`).exists()) ||
      (await gitCheckoutRefExists({ globalArgs: [], subcommand: "", args: [] }, cwd, ref))
    )
      return branch
  }
  return null
}

function syncsMain(operands: string[]): boolean {
  return operands[0] === "main" || (operands[0] === "origin" && operands.slice(1).includes("main"))
}

/** Keep recovery on an existing local main possible in a Git-flow repository. */
export async function usesMainAsBase(
  invocation: ParsedGitInvocationTokens,
  cwd: string,
  chainedChange = false
): Promise<boolean> {
  const { subcommand, args } = invocation
  const operands = args.filter((arg) => !arg.startsWith("-"))
  if (["fetch", "pull"].includes(subcommand)) return syncsMain(operands)
  if (!["checkout", "switch", "branch"].includes(subcommand)) return false
  if (subcommand === "checkout" && args.includes("--")) return false
  return await checkoutBasedOnMain(invocation, cwd, operands.at(-1), chainedChange)
}

async function checkoutBasedOnMain(
  invocation: ParsedGitInvocationTokens,
  cwd: string,
  last: string | undefined,
  chainedChange: boolean
) {
  const { subcommand } = invocation
  if (!["main", "origin/main"].includes(last ?? "")) return false
  if (gitBranchChange(invocation)) return true
  if (subcommand === "branch") return false
  if (chainedChange || last !== "main") return true
  return !(await gitCheckoutRefExists(invocation, cwd, "refs/heads/main"))
}

async function mainBaseDirectory(command: string, cwd: string): Promise<string | null> {
  const chainedChange = collectGitBranchChanges(command).length > 0
  for (const segment of splitShellSegments(command)) {
    const invocation = parseGitInvocationTokens(segment)
    if (invocation && (await usesMainAsBase(invocation, cwd, chainedChange)))
      return await gitInvocationDirectory(invocation.globalArgs, cwd)
  }
  return null
}

/**
 * Scanning the full history is intentional: release/hotfix authorization may have
 * been declared before compaction and must remain valid for the workflow.
 */
async function hasHotfixOrReleaseIntent(transcriptPath: string | undefined): Promise<boolean> {
  if (!transcriptPath) return false
  try {
    for await (const line of streamJsonlLines(transcriptPath)) {
      if (HOTFIX_RELEASE_KEYWORDS_RE.test(line)) return true
    }
  } catch {}
  return false
}

function extractInputDetails(hookInput: ToolHookInput): {
  toolName: string
  command: string
  cwd: string
} {
  return {
    toolName: hookInput.tool_name || "",
    command: (hookInput.tool_input?.command as string) || "",
    cwd: hookInput.cwd || process.cwd(),
  }
}

export async function evaluateGitFlowGate(input: unknown): Promise<SwizHookOutput> {
  const hookInput = toolHookInputSchema.parse(input) as ToolHookInput
  const { toolName, command, cwd } = extractInputDetails(hookInput)

  // Only applies to shell commands
  if (!isShellTool(toolName) || !command.includes("main")) return {}

  const target = await mainBaseDirectory(command, cwd)
  if (!target) return {}
  const integrationBase = await detectIntegrationBase(target)
  if (!integrationBase) {
    return preToolUseAllow(
      "Trunk-based workflow applies by project settings or absence of a Git-flow integration branch."
    )
  }

  if (await hasHotfixOrReleaseIntent(hookInput.transcript_path)) {
    return preToolUseAllow(
      `Hotfix/release workflow detected in transcript: ${command.substring(0, 50)}... is allowed.`
    )
  }

  // Block main interaction in git-flow for ordinary feature work
  return preToolUseDeny(`
Git-flow repository detected — \`${integrationBase}\` is the integration base.

Attempting: ${command.substring(0, 60)}...

Check existing work with \`git branch -r\` and \`gh pr list --state open\`.
For ordinary feature work, declare the target branch and integration base in an assistant message.
Use the existing issue branch if available. If a new branch is permitted and needed, create it from \`origin/${integrationBase}\`.

For a return to an existing local \`main\`, preserve your changes first and run \`git switch main\` separately.
For an authorized hotfix, release or production task, state its purpose in the transcript.
`)
}

const pretooluseGitFlowIntegrationBaseGate: SwizToolHook = {
  name: "pretooluse-gitflow-integration-base-gate",
  event: "preToolUse",
  timeout: 10,
  run(input) {
    return evaluateGitFlowGate(input)
  },
}

export default pretooluseGitFlowIntegrationBaseGate

if (import.meta.main) {
  await runSwizHookAsMain(pretooluseGitFlowIntegrationBaseGate)
}
