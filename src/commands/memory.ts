import { existsSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { formatActionPlan } from "../action-plan.ts"
import { AGENTS, type AgentDef } from "../agents.ts"
import { BOLD, CYAN, DIM, GREEN, RESET, YELLOW } from "../ansi.ts"
import { detectCurrentAgent } from "../detect.ts"
import { countFileWords } from "../file-metrics.ts"
import {
  COMPACT_MEMORY_SKILL_ID,
  compactionChecklistSteps,
  manualCompactionFallback,
  USE_COMPACT_MEMORY_SKILL,
} from "../memory-compaction-guidance.ts"
import { exceedsMemoryThresholds } from "../memory-thresholds.ts"
import { canonicalizePath, isPathWithinRoot, resolveProjectRoot } from "../project-identity.ts"
import { getProviderAdapter } from "../provider-adapters.ts"
import {
  DEFAULT_MEMORY_LINE_THRESHOLD,
  DEFAULT_MEMORY_WORD_THRESHOLD,
  readProjectSettings,
  readSwizSettings,
  resolveMemoryThresholds,
} from "../settings.ts"
import { skillAdvice } from "../skill-utils.ts"
import type { Command } from "../types.ts"
import { runMemoryMigration } from "./memory-migrate.ts"

// ─── Agent memory hierarchy definitions ─────────────────────────────────────

export interface MemorySource {
  label: string
  path: string
}

interface SourceThresholds {
  lines: number
  words: number
}

interface FileStats {
  lines: number
  words: number
  chars: number
}

interface SourceCheckResult {
  exceeded: boolean
  label: string
  path: string
}

interface ParsedMemoryArgs {
  strict: boolean
  /** With `strict`, warn about oversized files outside the repository instead of failing. */
  warnExternal: boolean
  view: boolean
  targetDir: string
  allAgents: boolean
  explicitAgent: AgentDef | undefined
}

const DEFAULT_THRESHOLD_INPUT = {
  memoryLineThreshold: DEFAULT_MEMORY_LINE_THRESHOLD,
  memoryWordThreshold: DEFAULT_MEMORY_WORD_THRESHOLD,
}
const WARNING_THRESHOLD_FACTOR = 0.9

/**
 * Returns the ordered list of rule/memory sources for an agent and target directory.
 * Sources are listed in precedence order: project-local first, then global.
 */
export async function getMemorySources(
  agent: AgentDef,
  targetDir: string
): Promise<MemorySource[]> {
  const adapter = getProviderAdapter(agent)
  if (!adapter) return []

  return adapter.getMemorySources(targetDir)
}

// ─── Display helpers ─────────────────────────────────────────────────────────

function fileSize(path: string): string {
  try {
    const s = statSync(path)
    if (s.size < 1024) return `${s.size}B`
    if (s.size < 1024 * 1024) return `${(s.size / 1024).toFixed(1)}KB`
    return `${(s.size / (1024 * 1024)).toFixed(1)}MB`
  } catch {
    return "?"
  }
}

function isPresentMemoryFile(path: string): boolean {
  try {
    const stats = statSync(path)
    return stats.isFile() && stats.size > 0
  } catch {
    return false
  }
}

function getThresholdStatus(
  stats: FileStats,
  thresholds: SourceThresholds
): { exceeded: boolean; indicator: string } {
  const exceeded = exceedsMemoryThresholds(stats, {
    lineThreshold: thresholds.lines,
    wordThreshold: thresholds.words,
  })
  if (exceeded) {
    return { exceeded: true, indicator: ` ${YELLOW}⚠${RESET}` }
  }

  const lineWarning = stats.lines > thresholds.lines * WARNING_THRESHOLD_FACTOR
  const wordWarning = stats.words > thresholds.words * WARNING_THRESHOLD_FACTOR
  if (lineWarning || wordWarning) {
    return { exceeded: false, indicator: ` ${DIM}→${RESET}` }
  }

  return { exceeded: false, indicator: "" }
}

async function printSource(
  source: MemorySource,
  index: number,
  thresholds: SourceThresholds,
  options: { compact?: boolean } = {}
): Promise<SourceCheckResult> {
  if (options.compact) {
    const size = fileSize(source.path)
    let exceeded = false
    let details = size
    let statusIndicator = ""
    const stats = await countFileWords(source.path)
    if (stats) {
      details += ` · ${stats.lines} lines · ${stats.words} words`
      const status = getThresholdStatus(stats, thresholds)
      exceeded = status.exceeded
      statusIndicator = status.indicator
    }
    console.log(`    - ${source.path} ${DIM}(${details})${RESET}${statusIndicator}`)

    return {
      exceeded,
      label: source.label,
      path: source.path,
    }
  }

  const exists = existsSync(source.path)
  const marker = exists ? `${GREEN}✓${RESET}` : `${DIM}✗${RESET}`
  const pathDisplay = exists ? source.path : `${DIM}${source.path}${RESET}`

  console.log(`  ${index + 1}. ${marker} ${BOLD}${source.label}${RESET}`)
  console.log(`     ${pathDisplay}`)

  let exceeded = false
  if (exists) {
    const size = fileSize(source.path)
    const stats = await countFileWords(source.path)

    let statsStr = size
    let statusIndicator = ""
    if (stats) {
      statsStr += ` · ${stats.lines} lines · ${stats.words} words · ${stats.chars} chars`
      const status = getThresholdStatus(stats, thresholds)
      exceeded = status.exceeded
      statusIndicator = status.indicator
    }
    console.log(`     ${DIM}${statsStr}${RESET}${statusIndicator}`)
  }

  console.log()

  return {
    exceeded,
    label: source.label,
    path: source.path,
  }
}

async function printSourceContent(source: MemorySource): Promise<void> {
  console.log(`     ${DIM}----- contents: ${source.path} -----${RESET}`)
  try {
    const content = await Bun.file(source.path).text()
    process.stdout.write(content)
    if (!content.endsWith("\n")) {
      process.stdout.write("\n")
    }
  } catch {
    console.log(`     ${YELLOW}(unable to read file content)${RESET}`)
  }
  console.log(`     ${DIM}----- end contents -----${RESET}`)
}

function parseMemoryArgs(args: string[]): ParsedMemoryArgs {
  const dirIdx = args.findIndex((arg) => arg === "--dir" || arg === "-d")
  const dirArg = dirIdx >= 0 ? args[dirIdx + 1] : undefined
  const explicitAgents = AGENTS.filter((agent) => args.includes(`--${agent.id}`))
  const allAgents = args.includes("--all")

  if (allAgents && explicitAgents.length > 0) {
    throw new Error("`--all` cannot be combined with an explicit agent flag.")
  }
  if (explicitAgents.length > 1) {
    throw new Error("Specify at most one agent: --claude, --cursor, --gemini, or --codex.")
  }

  return {
    targetDir: resolve(dirArg ?? process.cwd()),
    strict: args.includes("--strict"),
    warnExternal: args.includes("--warn-external"),
    view: args.includes("--view"),
    allAgents,
    explicitAgent: explicitAgents[0],
  }
}

function resolveThresholdSets(
  projectSettings: Awaited<ReturnType<typeof readProjectSettings>>,
  userSettings: Awaited<ReturnType<typeof readSwizSettings>>
): {
  project: ReturnType<typeof resolveMemoryThresholds>
  global: ReturnType<typeof resolveMemoryThresholds>
} {
  const userThresholdInputs = {
    memoryLineThreshold: userSettings?.memoryLineThreshold,
    memoryWordThreshold: userSettings?.memoryWordThreshold,
  }

  return {
    project: resolveMemoryThresholds(projectSettings, userThresholdInputs, DEFAULT_THRESHOLD_INPUT),
    global: resolveMemoryThresholds({}, userThresholdInputs, DEFAULT_THRESHOLD_INPUT),
  }
}

// ─── Run helpers ─────────────────────────────────────────────────────────────

function resolveTargetAgents(allAgents: boolean, explicitAgent: AgentDef | undefined): AgentDef[] {
  if (allAgents) return AGENTS
  if (explicitAgent) return [explicitAgent]
  const detected = detectCurrentAgent()
  return detected ? [detected] : AGENTS
}

function printMemoryHeader(targetAgents: AgentDef[], targetDir: string, showingAll: boolean): void {
  console.log(`\n  ${BOLD}swiz memory${RESET}`)
  console.log(
    showingAll ? `  Agents: ${CYAN}all${RESET}` : `  Agent: ${CYAN}${targetAgents[0]!.name}${RESET}`
  )
  console.log(`  Target: ${targetDir}\n`)
}

function printAgentHeader(
  agent: AgentDef,
  showingAll: boolean,
  renderedCount: number,
  existingCount: number,
  thresholds: ReturnType<typeof resolveMemoryThresholds>
): void {
  if (showingAll) {
    if (renderedCount > 0) console.log()
    console.log(`  ${BOLD}${agent.name}${RESET}`)
  } else {
    console.log(`  ${BOLD}Rule hierarchy${RESET} ${DIM}(${existingCount} files present)${RESET}\n`)
  }
  const tLine = thresholds.memoryLineThreshold
  const tWord = thresholds.memoryWordThreshold
  const suffix = showingAll ? "" : "\n"
  console.log(`  ${DIM}Thresholds: ${tLine} lines · ${tWord} words${RESET}${suffix}`)
}

type ThresholdSets = {
  project: ReturnType<typeof resolveMemoryThresholds>
  global: ReturnType<typeof resolveMemoryThresholds>
}

async function renderSourceList(
  agent: AgentDef,
  existing: MemorySource[],
  showingAll: boolean,
  view: boolean,
  thresholdSets: ThresholdSets
): Promise<Array<SourceCheckResult & { agentName: string }>> {
  const results: Array<SourceCheckResult & { agentName: string }> = []
  for (const [si, source] of existing.entries()) {
    const isGlobal = source.label.startsWith("Global")
    const t = isGlobal ? thresholdSets.global : thresholdSets.project
    const result = await printSource(
      source,
      si,
      { lines: t.memoryLineThreshold, words: t.memoryWordThreshold },
      { compact: showingAll }
    )
    if (view) await printSourceContent(source)
    if (result.exceeded) results.push({ ...result, agentName: agent.name })
  }
  return results
}

async function renderAgentSources(
  targetAgents: AgentDef[],
  targetDir: string,
  showingAll: boolean,
  view: boolean,
  thresholdSets: ThresholdSets
): Promise<Array<SourceCheckResult & { agentName: string }>> {
  const exceededFiles: Array<SourceCheckResult & { agentName: string }> = []
  const seen = new Set<string>()
  let renderedAgentCount = 0

  for (const [agentIndex, agent] of targetAgents.entries()) {
    const sources = await getMemorySources(agent, targetDir)
    // Several providers can expose the same project rules under different names.
    const existing = sources.filter(({ path }) => {
      if (!isPresentMemoryFile(path)) return false
      const physical = canonicalizePath(path)
      if (seen.has(physical)) return false
      seen.add(physical)
      return true
    })
    if (existing.length === 0) {
      if (!showingAll) {
        const msg = sources.length === 0 ? "sources defined" : "files found"
        console.log(`  ${YELLOW}No memory ${msg} for ${agent.name}${RESET}\n`)
      }
      continue
    }

    printAgentHeader(agent, showingAll, renderedAgentCount, existing.length, thresholdSets.project)
    const results = await renderSourceList(agent, existing, showingAll, view, thresholdSets)
    exceededFiles.push(...results)
    renderedAgentCount++
    if (!showingAll && agentIndex < targetAgents.length - 1) console.log()
  }

  return exceededFiles
}

function formatExceededFiles(files: Array<SourceCheckResult & { agentName: string }>): string {
  return files.map((f) => `  - ${f.agentName}: ${f.label} (${f.path})`).join("\n")
}

function warnExternalFiles(files: Array<SourceCheckResult & { agentName: string }>): void {
  console.log(
    `\n  ${YELLOW}Warning:${RESET} memory file(s) outside this repository exceed size thresholds:\n` +
      `${formatExceededFiles(files)}\n` +
      "  This does not fail the check. Their owner can shorten them separately."
  )
}

function throwStrictError(
  exceededFiles: Array<SourceCheckResult & { agentName: string }>,
  projectThresholds: ReturnType<typeof resolveMemoryThresholds>
): never {
  const fileList = formatExceededFiles(exceededFiles)
  const compactAdvice = skillAdvice(
    COMPACT_MEMORY_SKILL_ID,
    `${USE_COMPACT_MEMORY_SKILL} to reduce each file below thresholds.`,
    manualCompactionFallback("each file")
  )
  const compactionChecklist = formatActionPlan(
    compactionChecklistSteps("Re-check each file after edits with `wc -l` and `wc -w`."),
    { header: "Compaction checklist:" }
  ).trimEnd()
  throw new Error(
    [
      `Memory file(s) exceed size thresholds:\n${fileList}`,
      `\nThresholds: ${projectThresholds.memoryLineThreshold} lines, ${projectThresholds.memoryWordThreshold} words`,
      `\n${compactAdvice}`,
      `\n${compactionChecklist}`,
    ].join("\n")
  )
}

// ─── Command ─────────────────────────────────────────────────────────────────

export const memoryCommand: Command = {
  name: "memory",
  description: "Show hierarchical rule/memory files for one or all agents",
  usage:
    "swiz memory [--dir <path>] [--strict [--warn-external]] [--view] [--all|--claude|--cursor|--gemini|--codex] | swiz memory migrate --manifest <path> [--source <directory> | --apply | --verify]",
  options: [
    { flags: "--dir, -d <path>", description: "Target project directory (default: cwd)" },
    { flags: "--strict", description: "Exit with error if any memory file exceeds its threshold" },
    {
      flags: "--warn-external",
      description: "With --strict, only warn about oversized files outside the repository",
    },
    { flags: "--view", description: "Print full content for each included memory file" },
    {
      flags: "--all",
      description:
        "Show all agents (default when no agent context is detected and no agent flag is provided)",
    },
    { flags: "--claude", description: "Force Claude Code agent" },
    { flags: "--cursor", description: "Force Cursor agent" },
    { flags: "--gemini", description: "Force Gemini CLI agent" },
    { flags: "--codex", description: "Force Codex CLI agent" },
    { flags: "migrate --manifest <path>", description: "Use a private migration manifest" },
    { flags: "--source <directory>", description: "Inventory an external memory directory" },
    { flags: "--apply", description: "Apply a reviewed memory migration" },
    { flags: "--verify", description: "Verify a memory migration" },
  ],
  async run(args: string[]) {
    if (args[0] === "migrate") {
      console.log(await runMemoryMigration(args.slice(1)))
      return
    }
    const { targetDir, strict, warnExternal, view, allAgents, explicitAgent } =
      parseMemoryArgs(args)
    const targetAgents = resolveTargetAgents(allAgents, explicitAgent)
    const showingAllAgents = targetAgents.length > 1

    printMemoryHeader(targetAgents, targetDir, showingAllAgents)

    const projectRoot = await resolveProjectRoot(targetDir)
    const projectSettings = await readProjectSettings(projectRoot)
    const userSettings = await readSwizSettings({ strict: false })
    const thresholdSets = resolveThresholdSets(projectSettings, userSettings)

    const exceededFiles = await renderAgentSources(
      targetAgents,
      targetDir,
      showingAllAgents,
      view,
      thresholdSets
    )

    if (!strict) return
    // A commit cannot fix a file it does not contain, such as the user's global rules.
    const isBlocking = ({ path }: SourceCheckResult) =>
      !warnExternal || isPathWithinRoot(canonicalizePath(path), projectRoot)
    const external = exceededFiles.filter((file) => !isBlocking(file))
    const blocking = exceededFiles.filter(isBlocking)
    if (external.length > 0) warnExternalFiles(external)
    if (blocking.length > 0) throwStrictError(blocking, thresholdSets.project)
  },
}
