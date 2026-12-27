#!/usr/bin/env bun
// PreToolUse hook: Block git push when its nearest repository guide exceeds the configured word limit.
// Threshold is configurable via `swiz settings set memory-word-threshold <N>` (default: 5000).

import { formatActionPlan } from "../src/action-plan.ts"
import { resolveShellCwd } from "../src/cwd.ts"
import { countFileWords } from "../src/file-metrics.ts"
import {
  compactionChecklistSteps,
  USE_COMPACT_MEMORY_SKILL,
} from "../src/memory-compaction-guidance.ts"
import { resolveProjectRoot } from "../src/project-identity.ts"
import { nearestProjectGuide } from "../src/project-memory.ts"
import {
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizToolHook,
} from "../src/SwizHook.ts"
import { toolHookInputSchema } from "../src/schemas.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import { gitPushInvocations } from "../src/utils/git-push-target.ts"
import { resolveThresholds } from "./posttooluse-memory-size.ts"

export async function evaluatePretooluseClaudeWordLimit(input: unknown): Promise<SwizHookOutput> {
  const hookInput = toolHookInputSchema.parse(input)
  if (!isShellTool(hookInput.tool_name ?? "")) return {}

  const command =
    typeof hookInput.tool_input?.command === "string" ? hookInput.tool_input.command : ""
  if (!command.includes("push")) return {}

  const pushes = await gitPushInvocations(command, resolveShellCwd(hookInput).cwd)
  const seen = new Set<string>()
  for (const { cwd } of pushes) {
    const reason = await checkPushGuide(cwd, seen)
    if (reason) return preToolUseDeny(reason)
  }
  return {}
}

async function checkPushGuide(cwd: string, seen: Set<string>): Promise<string | null> {
  const root = await resolveProjectRoot(cwd)
  let guide: string | null
  try {
    guide = nearestProjectGuide(cwd, root)
  } catch (error) {
    return `Cannot verify the guide size before pushing. ${error}`
  }
  if (!guide || seen.has(guide)) return null
  seen.add(guide)
  const [stats, { wordThreshold }] = await Promise.all([
    countFileWords(guide),
    resolveThresholds(root),
  ])
  return stats && stats.words > wordThreshold
    ? pushLimitReason(guide, stats.words, wordThreshold)
    : null
}

function pushLimitReason(guide: string, words: number, limit: number): string {
  const over = words - limit
  const checklist = formatActionPlan(
    compactionChecklistSteps("Re-check the listed guide with `wc -w <file>`."),
    { header: "Compaction checklist:" }
  )
  return `${guide} exceeds ${limit}-word limit: ${words} words (${over} over).

${USE_COMPACT_MEMORY_SKILL} to reduce this guide by at least ${over + 1} words before pushing.

${checklist}`
}

const pretooluseClaudeWordLimit: SwizToolHook = {
  name: "pretooluse-claude-word-limit",
  event: "preToolUse",
  timeout: 5,
  run(input) {
    return evaluatePretooluseClaudeWordLimit(input)
  },
}

export default pretooluseClaudeWordLimit

if (import.meta.main) {
  await runSwizHookAsMain(pretooluseClaudeWordLimit)
}
