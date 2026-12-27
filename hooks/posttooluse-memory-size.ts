#!/usr/bin/env bun

// PostToolUse hook: Advise compaction of an edited guide or memory note.
// Non-blocking — injects additionalContext with compaction instructions.
// Thresholds are configurable via global (~/.swiz/settings.json) and project (.swiz/config.json).

import { basename, dirname, resolve } from "node:path"
import { formatActionPlan } from "../src/action-plan.ts"
import { countContentStats } from "../src/file-metrics.ts"
import {
  COMPACT_MEMORY_SKILL_ID,
  compactionChecklistSteps,
  manualCompactionFallback,
  USE_COMPACT_MEMORY_SKILL,
} from "../src/memory-compaction-guidance.ts"
import { getMemoryThresholdViolations } from "../src/memory-thresholds.ts"
import { resolveProjectRoot } from "../src/project-identity.ts"
import { isProjectGuide, physicalMemoryEditPath } from "../src/project-memory.ts"
import {
  buildContextHookOutput,
  runSwizHookAsMain,
  type SwizHook,
  type SwizHookOutput,
} from "../src/SwizHook.ts"
import { toolHookInputSchema } from "../src/schemas.ts"
import {
  DEFAULT_MEMORY_LINE_THRESHOLD,
  DEFAULT_MEMORY_WORD_THRESHOLD,
  readProjectSettings,
  readSwizSettings,
} from "../src/settings.ts"
import { skillAdvice } from "../src/skill-utils.ts"
import { extractFileEditTargetPaths, isFileEditTool } from "../src/tool-matchers.ts"

/** Exact guide names also match bare relative paths from Edit and Write. */
export function isMemoryFile(filePath: string): boolean {
  if (isProjectGuide(filePath) || basename(filePath) === "MEMORY.md") return true
  return /(?:^|\/)(?:\.swiz|\.claude(?:\/.*)?)\/memory\/.+\.md$/.test(filePath)
}

export function countStats(content: string): { lines: number; words: number } {
  const { lines, words } = countContentStats(content)
  return { lines, words }
}

/** Resolve thresholds: project config > global config > defaults. */
export async function resolveThresholds(
  cwd: string
): Promise<{ lineThreshold: number; wordThreshold: number }> {
  const globalSettings = await readSwizSettings()
  const projectSettings = await readProjectSettings(cwd)

  return {
    lineThreshold:
      projectSettings?.memoryLineThreshold ??
      globalSettings.memoryLineThreshold ??
      DEFAULT_MEMORY_LINE_THRESHOLD,
    wordThreshold:
      projectSettings?.memoryWordThreshold ??
      globalSettings.memoryWordThreshold ??
      DEFAULT_MEMORY_WORD_THRESHOLD,
  }
}

function buildViolationContext(filePath: string, violations: string[]): string {
  const name = basename(filePath)
  const compactAdvice = skillAdvice(
    COMPACT_MEMORY_SKILL_ID,
    `${USE_COMPACT_MEMORY_SKILL} to reduce ${name} below thresholds.`,
    manualCompactionFallback(name)
  )
  const compactionChecklist = formatActionPlan(
    compactionChecklistSteps("Re-check the listed file with `wc -lw <file>`."),
    { header: "Compaction checklist:" }
  ).trimEnd()

  return [
    `${filePath} exceeds size thresholds after edit: ${violations.join(", ")}.`,
    compactAdvice,
    compactionChecklist,
  ].join("\n\n")
}

export async function evaluatePosttooluseMemorySize(input: unknown): Promise<SwizHookOutput> {
  const hookInput = toolHookInputSchema.parse(input)
  if (!isFileEditTool(hookInput.tool_name ?? "")) return {}
  const cwd = hookInput.cwd ?? process.cwd()
  const seen = new Set<string>()
  const messages: string[] = []
  for (const target of extractFileEditTargetPaths(hookInput.tool_input ?? {})) {
    const path = resolve(cwd, target)
    if (!isMemoryFile(path)) continue
    const message = await checkMemoryEdit(path, cwd, seen)
    if (message) messages.push(message)
  }
  return messages.length ? buildContextHookOutput("PostToolUse", messages.join("\n\n")) : {}
}

async function checkMemoryEdit(
  path: string,
  cwd: string,
  seen: Set<string>
): Promise<string | null> {
  try {
    const physical = physicalMemoryEditPath(path)
    if (seen.has(physical)) return null
    seen.add(physical)
    const file = Bun.file(physical)
    if (!(await file.exists())) return null
    const root = await resolveProjectRoot(isProjectGuide(path) ? dirname(physical) : cwd)
    const thresholds = await resolveThresholds(root)
    const violations = getMemoryThresholdViolations(countStats(await file.text()), thresholds)
    return violations.length ? buildViolationContext(physical, violations) : null
  } catch (error) {
    return `Could not verify memory size at ${path}. ${error}`
  }
}

const posttooluseMemorySize: SwizHook<Record<string, any>> = {
  name: "posttooluse-memory-size",
  event: "postToolUse",
  matcher: "Edit|Write",
  timeout: 5,
  run(input) {
    return evaluatePosttooluseMemorySize(input)
  },
}

export default posttooluseMemorySize

if (import.meta.main) {
  await runSwizHookAsMain(posttooluseMemorySize)
}
