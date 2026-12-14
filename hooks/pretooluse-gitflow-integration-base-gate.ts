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
import { collectGitBranchChanges } from "../src/utils/git-utils.ts"
import { parseGitInvocationTokens, splitShellSegments } from "../src/utils/shell-patterns.ts"

// Detect commands that create or fetch from main/default branch
const GIT_FETCH_FROM_MAIN_RE = /\bgit\s+(?:pull|fetch)\s+(?:origin\s+)?main(?=\s|$)/
const GIT_BRANCH_FROM_MAIN_RE =
  /\bgit\s+(?:checkout\s+-[bB]|branch)\s+(?:\S+\s+)?(?:origin\/)?main(?=\s|$)/
const GIT_CHECKOUT_TO_MAIN_RE =
  /\bgit\s+(?:checkout|switch)\s+(?:origin\/)?main(?=\s|$)(?!\s+-[bB])/

// Keywords that indicate hotfix, release, or production workflows
const HOTFIX_RELEASE_KEYWORDS_RE =
  /\b(?:hotfix|release|production|backport|emergency|critical|patch)\b/i

async function detectIntegrationBase(cwd: string): Promise<string | null> {
  // Explicit project policy takes precedence over an old remote-tracking dev ref.
  if ((await readProjectSettings(cwd))?.trunkMode) return null
  for (const branch of ["dev", "develop"]) {
    if (await Bun.file(`${cwd}/.git/refs/remotes/origin/${branch}`).exists()) return branch
  }
  return null
}

function branchesFromMain(segment: string): boolean {
  return GIT_BRANCH_FROM_MAIN_RE.test(segment) && collectGitBranchChanges(segment).length > 0
}

async function usesMainAsBase(command: string, cwd: string): Promise<boolean> {
  for (const segment of splitShellSegments(command)) {
    const invocation = parseGitInvocationTokens(segment)
    if (!invocation) continue
    if (GIT_FETCH_FROM_MAIN_RE.test(segment) || branchesFromMain(segment)) return true
    if (!GIT_CHECKOUT_TO_MAIN_RE.test(segment)) continue

    // Returning to the existing local default branch is part of stop recovery.
    // A remote ref, implicit branch creation or a chained branch change is different.
    if (invocation.args.length !== 1 || invocation.args[0] !== "main") return true
    if (collectGitBranchChanges(command).length > 0) return true
    if (!(await gitCheckoutRefExists(invocation, cwd, "refs/heads/main"))) return true
  }
  return false
}

function isHotfixOrReleaseIntent(transcript: string): boolean {
  return HOTFIX_RELEASE_KEYWORDS_RE.test(transcript)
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

  if (!(await usesMainAsBase(command, cwd))) return {}
  const integrationBase = await detectIntegrationBase(cwd)
  if (!integrationBase) {
    return preToolUseAllow(
      "Trunk-based workflow applies by project settings or absence of a Git-flow integration branch."
    )
  }

  // Full-history read is intentional: release/hotfix authorization may have
  // been declared before compaction and must remain valid for the workflow.
  const transcript = hookInput.transcript_path
    ? await Bun.file(hookInput.transcript_path)
        .text()
        .catch(() => "")
    : ""

  if (isHotfixOrReleaseIntent(transcript)) {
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
