#!/usr/bin/env bun

// PreToolUse hook: Prevent repository guides from exceeding the configured word limit.
// Blocks Edit/Write operations that would push the file over the threshold.
// Threshold is read from project > global > default (5000) settings, matching
// posttooluse-memory-size.ts and `swiz memory --strict` pre-commit enforcement.
//
// Dual-mode: exports a SwizHook for inline dispatch and remains
// executable as a standalone script for backwards compatibility and testing.

import { dirname, resolve } from "node:path"
import { countMarkdownWords } from "../src/markdown-word-count.ts"
import {
  COMPACT_MEMORY_SKILL_ID,
  compactionChecklistSteps,
  manualCompactionGuidanceFallback,
  USE_COMPACT_MEMORY_SKILL,
} from "../src/memory-compaction-guidance.ts"
import { resolveProjectRoot } from "../src/project-identity.ts"
import { isProjectGuide, physicalMemoryEditPath } from "../src/project-memory.ts"
import {
  preToolUseAllow,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHook,
} from "../src/SwizHook.ts"
import type { FileEditHookInput } from "../src/schemas.ts"
import { skillAdvice } from "../src/skill-utils.ts"
import { extractFileEditTargetPaths, isFileEditTool } from "../src/tool-matchers.ts"
import { computeProjectedContent } from "../src/utils/edit-projection.ts"
import { formatActionPlan } from "../src/utils/inline-hook-helpers.ts"
import { resolveThresholds } from "./posttooluse-memory-size.ts"

async function buildWordLimitDenyReason(
  filePath: string,
  projectedWordCount: number,
  wordThreshold: number
): Promise<string> {
  const currentContent = await Bun.file(filePath)
    .text()
    .catch(() => "")
  const currentWordCount = countMarkdownWords(currentContent)
  const skill = skillAdvice(
    COMPACT_MEMORY_SKILL_ID,
    `${USE_COMPACT_MEMORY_SKILL} to reduce the file below ${wordThreshold} words, then retry this edit.`,
    manualCompactionGuidanceFallback()
  )
  const inlineChecklist = formatActionPlan(
    compactionChecklistSteps("Re-check the listed guide with `wc -w <file>`."),
    { header: "Compaction checklist:" }
  )
  return (
    `${filePath} word limit exceeded.\n\n` +
    `Current: ${currentWordCount} words\n` +
    `After edit: ${projectedWordCount} words\n` +
    `Limit: ${wordThreshold} words\n\n` +
    `${skill}\n\n` +
    `${inlineChecklist}`
  )
}

async function checkWordLimit(input: FileEditHookInput, target: string) {
  const toolName = input.tool_name ?? ""
  const cwd = input.cwd ?? process.cwd()
  const path = resolve(cwd, target)
  let filePath: string
  try {
    filePath = physicalMemoryEditPath(path)
  } catch (error) {
    return preToolUseDeny(`Cannot verify the guide before editing. ${error}`)
  }
  const { wordThreshold } = await resolveThresholds(await resolveProjectRoot(dirname(filePath)))
  const projectedContent = await computeProjectedContent(
    toolName,
    filePath,
    (input.tool_input as Record<string, any>) ?? {}
  )
  if (projectedContent === null) return preToolUseAllow("")
  const projectedWordCount = countMarkdownWords(projectedContent)

  if (projectedWordCount > wordThreshold) {
    return preToolUseDeny(
      await buildWordLimitDenyReason(filePath, projectedWordCount, wordThreshold)
    )
  }

  return preToolUseAllow("")
}

const pretoolusClaudeMdWordLimit: SwizHook<FileEditHookInput> = {
  name: "pretooluse-claude-md-word-limit",
  event: "preToolUse",
  matcher: "Edit|Write",
  timeout: 5,

  async run(input) {
    if (!isFileEditTool(input.tool_name ?? "")) return {}
    // A batch cannot be projected as one file. PostToolUse checks every physical target.
    const targets = extractFileEditTargetPaths(input.tool_input ?? {})
    if (targets.length !== 1 || !isProjectGuide(targets[0]!)) return {}

    try {
      return await checkWordLimit(input, targets[0]!)
    } catch {
      return preToolUseAllow("")
    }
  },
}

export default pretoolusClaudeMdWordLimit

// ─── Standalone execution (file-based dispatch / manual testing) ────────────
if (import.meta.main) await runSwizHookAsMain(pretoolusClaudeMdWordLimit)
