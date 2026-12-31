#!/usr/bin/env bun
// Stop hook: Block stop if any memory file exceeds the configured size thresholds.
// Checks the nearest project guide separately from project and agent memory notes.
// Uses the same threshold resolution and file matching as posttooluse-memory-size.ts
// to ensure the two hooks cannot drift independently.
//
// Performance: uses an incremental mtime/size index at .swiz/memory-index.json so
// unchanged files are not re-read on every stop invocation.
//
// Dual-mode: SwizStopHook for inline dispatch + subprocess via runSwizHookAsMain.

import { existsSync } from "node:fs"
import { mkdir, readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { formatActionPlan } from "../src/action-plan.ts"
import { GIT_DIR_NAME } from "../src/git-helpers.ts"
import { getHomeDirWithFallback } from "../src/home.ts"
import {
  COMPACT_MEMORY_SKILL_ID,
  compactionChecklistSteps,
  manualCompactionFallback,
  USE_COMPACT_MEMORY_SKILL,
} from "../src/memory-compaction-guidance.ts"
import { getMemoryThresholdViolations } from "../src/memory-thresholds.ts"
import { NODE_MODULES_DIR } from "../src/node-modules-path.ts"
import { canonicalizePath, isPathWithinRoot } from "../src/project-identity.ts"
import { projectKeyFromCwd } from "../src/project-key.ts"
import {
  guideInDirectory,
  isProjectGuide,
  type ProjectMemoryLocation,
  projectMemorySources,
  resolveProjectMemory,
} from "../src/project-memory.ts"
import { isGitRepoForHookPayload } from "../src/repository-capability.ts"
import type { SwizHookOutput, SwizStopHook } from "../src/SwizHook.ts"
import { runSwizHookAsMain } from "../src/SwizHook.ts"
import { type StopHookInput, stopHookInputSchema } from "../src/schemas.ts"
import { readSwizSettings } from "../src/settings.ts"
import { skillAdvice } from "../src/skill-utils.ts"
import { blockStopObj } from "../src/utils/hook-response.ts"
import { cleanPeerBranch } from "../src/utils/session-branch-ownership.ts"
import { countStats, isMemoryFile, resolveThresholds } from "./posttooluse-memory-size.ts"

interface MemoryViolation {
  filePath: string
  basename: string
  lines: number
  words: number
  violations: string[]
}

/** Cached entry stored in .swiz/memory-index.json per discovered file. */
interface IndexEntry {
  /** Last-modified time in milliseconds (from stat.mtimeMs). */
  mtime: number
  /** File size in bytes (from stat.size). Used alongside mtime as cache key. */
  size: number
  lines: number
  words: number
}

type MemoryIndex = Record<string, IndexEntry>

/** Path to the persistent incremental index for a project. */
export function indexPath(cwd: string): string {
  return join(cwd, ".swiz", "memory-index.json")
}

/** Load the existing index from disk; returns empty object on any error. */
export async function loadIndex(cwd: string): Promise<MemoryIndex> {
  try {
    const text = await Bun.file(indexPath(cwd)).text()
    return JSON.parse(text) as MemoryIndex
  } catch {
    return {}
  }
}

/** Persist the updated index. Silently ignores write failures. */
export async function saveIndex(cwd: string, index: MemoryIndex): Promise<void> {
  try {
    const dir = join(cwd, ".swiz")
    await mkdir(dir, { recursive: true })
    await Bun.write(indexPath(cwd), JSON.stringify(index, null, 2))
  } catch {
    // Non-fatal: next invocation will simply do a full read for missed entries.
  }
}

/** Preserve the bounded note scan without treating descendant guides as active. */
async function findMemoryFiles(dir: string, maxDepth = 4): Promise<string[]> {
  const results: string[] = []
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth) return
    const entries = await readdir(current, { withFileTypes: true }).catch(() => [])
    if (depth > 0 && entries.some((entry) => entry.name === GIT_DIR_NAME)) return
    const visible = entries.filter(({ name }) => name !== NODE_MODULES_DIR && !name.startsWith("."))
    for (const entry of visible) {
      const full = join(current, entry.name)
      if (entry.isFile() && isMemoryFile(full) && !isProjectGuide(full)) {
        results.push(full)
      } else if (entry.isDirectory()) {
        await walk(full, depth + 1)
      }
    }
  }
  await walk(dir, 0)
  return results
}

async function resolveFileStats(
  filePath: string,
  index: MemoryIndex
): Promise<{ mtime: number; size: number; lines: number; words: number } | null> {
  let fileInfo: { mtime: number; size: number }
  try {
    const s = await stat(filePath)
    fileInfo = { mtime: s.mtimeMs, size: s.size }
  } catch {
    return null
  }

  const cached = index[filePath]
  if (cached && cached.mtime === fileInfo.mtime && cached.size === fileInfo.size) {
    return { ...fileInfo, lines: cached.lines, words: cached.words }
  }

  const file = Bun.file(filePath)
  if (!(await file.exists())) return null
  const content = await file.text()
  const stats = countStats(content)
  return { ...fileInfo, ...stats }
}

/**
 * `pretooluse-sandboxed-edits` denies the global guide and global memory unless
 * the session runs inside `~/.claude`. Blocking stop on them there asks for an
 * edit the agent cannot make (#1081).
 */
async function canEditGlobalMemory(claudeDir: string, cwd: string): Promise<boolean> {
  if (isPathWithinRoot(canonicalizePath(cwd), canonicalizePath(claudeDir))) return true
  return !(await readSwizSettings()).sandboxedEdits
}

/**
 * Memory files in the agent home that belong to this session: this project's
 * auto-memory, plus the global guide and memory directory when it can edit them.
 * Walking all of `~/.claude` reached `projects/<every project>/memory/`, so one
 * oversized index in another repository blocked stop in every session.
 */
async function homeMemoryFiles(home: string, cwd: string): Promise<string[]> {
  if (!home) return []
  const claudeDir = join(home, ".claude")
  const files = await findMemoryFiles(join(claudeDir, "projects", projectKeyFromCwd(cwd), "memory"))
  if (!(await canEditGlobalMemory(claudeDir, cwd))) return files
  const globalRules = guideInDirectory(claudeDir)
  if (globalRules) files.push(globalRules)
  files.push(...(await findMemoryFiles(join(claudeDir, "memory"))))
  return files
}

async function collectUniqueMemoryFiles(
  cwd: string,
  home: string,
  location: ProjectMemoryLocation | null
): Promise<string[]> {
  const project = location ? (await projectMemorySources(location)).map((s) => s.path) : []
  const files = [...project, ...(await findMemoryFiles(cwd)), ...(await homeMemoryFiles(home, cwd))]
  return [...new Set(files.filter((path) => existsSync(path)).map(canonicalizePath))]
}

async function scanMemoryFiles(
  allFiles: string[],
  index: MemoryIndex,
  thresholds: { lineThreshold: number; wordThreshold: number }
): Promise<{ updatedIndex: MemoryIndex; violations: MemoryViolation[] }> {
  const updatedIndex: MemoryIndex = {}
  const violations: MemoryViolation[] = []

  for (const filePath of allFiles) {
    const stats = await resolveFileStats(filePath, index)
    if (!stats) continue

    updatedIndex[filePath] = {
      mtime: stats.mtime,
      size: stats.size,
      lines: stats.lines,
      words: stats.words,
    }

    // The five-minute editing grace period applies only to this guide.
    if (isProjectGuide(filePath) && Date.now() - stats.mtime < 5 * 60_000) continue
    const fileViolations = getMemoryThresholdViolations(
      { lines: stats.lines, words: stats.words },
      thresholds
    )
    if (fileViolations.length > 0) {
      violations.push({
        filePath,
        basename: filePath.split("/").pop() ?? filePath,
        lines: stats.lines,
        words: stats.words,
        violations: fileViolations,
      })
    }
  }
  return { updatedIndex, violations }
}

function buildMemoryViolationReason(
  violations: MemoryViolation[],
  lineThreshold: number,
  wordThreshold: number
): string {
  const summary = violations.map((v) => `  ${v.filePath}: ${v.violations.join(", ")}`).join("\n")
  const compactAdvice = skillAdvice(
    COMPACT_MEMORY_SKILL_ID,
    `${USE_COMPACT_MEMORY_SKILL} to reduce each file below thresholds.`,
    manualCompactionFallback("each file")
  )

  const steps = [
    compactAdvice,
    ...compactionChecklistSteps("Re-check each file with `wc -l <file>` and `wc -w <file>`."),
  ]
  return (
    `Memory file(s) exceed size thresholds:\n\n${summary}\n\n` +
    `Thresholds: ${lineThreshold} lines, ${wordThreshold} words.\n\n` +
    `Compact the listed file(s) before stopping.\n` +
    formatActionPlan(steps)
  )
}

function hasIndexEntries(index: MemoryIndex, updated: MemoryIndex): boolean {
  return Object.keys(index).length > 0 || Object.keys(updated).length > 0
}

export async function evaluateStopMemorySize(input: StopHookInput): Promise<SwizHookOutput> {
  const parsed = stopHookInputSchema.parse(input)
  const cwd = parsed.cwd ?? process.cwd()

  if (!(await isGitRepoForHookPayload(parsed, cwd))) return {}

  const home = getHomeDirWithFallback("")
  let location: ProjectMemoryLocation | null
  let allFiles: string[]
  try {
    location = await resolveProjectMemory(cwd)
    allFiles = await collectUniqueMemoryFiles(cwd, home, location)
  } catch (error) {
    return blockStopObj(`Cannot verify memory sizes. ${error}`)
  }
  const thresholds = await resolveThresholds(location?.root ?? cwd)
  const index = await loadIndex(cwd)
  const { updatedIndex, violations } = await scanMemoryFiles(allFiles, index, thresholds)
  // An observer's cache write can itself create an unowned change during Stop.
  if (hasIndexEntries(index, updatedIndex) && !(await cleanPeerBranch(parsed)))
    await saveIndex(cwd, updatedIndex)

  if (violations.length === 0) return {}
  return blockStopObj(
    buildMemoryViolationReason(violations, thresholds.lineThreshold, thresholds.wordThreshold)
  )
}

const stopMemorySize: SwizStopHook = {
  name: "stop-memory-size",
  event: "stop",
  timeout: 10,
  cooldownSeconds: 3600,

  run(input) {
    return evaluateStopMemorySize(input)
  },
}

export default stopMemorySize

if (import.meta.main) {
  await runSwizHookAsMain(stopMemorySize)
}
