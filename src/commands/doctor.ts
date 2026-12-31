import { join } from "node:path"
import { AGENTS } from "../agents.ts"
import { BOLD, DIM, GREEN, RED, RESET, YELLOW } from "../ansi.ts"
import { repairCodexHookSources } from "../codex-hook-config.ts"
import { debugLog, stderrLog } from "../debug.ts"
import { CODEX_SESSION_END_MAX_SEC } from "../dispatch/timeouts.ts"
import { SWIZ_ROOT } from "../swiz-hook-commands.ts"
import type { Command } from "../types.ts"
import { isDaemonReady } from "./daemon/daemon-admin.ts"
import { type AggressiveHookReplacement, replaceAgentHooksWithSwiz } from "./doctor/aggressive.ts"
import {
  type AutoFixContext,
  collectDoctorChecks,
  printDoctorReport,
  runDoctorChecks,
} from "./doctor/check-runner.ts"
import { DIAGNOSTIC_CHECKS } from "./doctor/checks"
import { needsCleanupLaunchAgentRepair } from "./doctor/checks/cleanup-launch-agent.ts"
import {
  codexHookCheckName,
  codexHookDirectories,
  codexHookSourcesCheck,
} from "./doctor/checks/codex-hook-sources.ts"
import {
  codexPluginTimeoutCheck,
  needsCodexPluginTimeoutRepair,
  repairCodexPluginTimeout,
} from "./doctor/checks/codex-plugin-timeout.ts"
import {
  findMissingConfigScriptPaths,
  fixMissingConfigScripts,
} from "./doctor/checks/shared-scripts.ts"
import { autoCleanup, runCleanupCommand } from "./doctor/cleanup.ts"
import type { CodexProcessRuntime } from "./doctor/cleanup-codex-processes.ts"
import type { fixLowDisk } from "./doctor/disk.ts"
import {
  displayPath,
  fixInvalidSkillEntries,
  fixSkillConflicts,
  fixStalePluginCache,
  type InvalidSkillEntry,
  removeInvalidCategoryFields,
} from "./doctor/fix.ts"
import type { CheckResult, DiagnosticCheck } from "./doctor/types.ts"
import { installCleanupLaunchAgent } from "./install/cleanup-agent.ts"

export { checkAgentConfigSync } from "./doctor/checks/agent-config-sync.ts"
export { truncateJsonlFile } from "./doctor/cleanup.ts"
export {
  type CleanupArgs,
  decodeProjectPath,
  parseCleanupArgs,
  walkDecode,
} from "./doctor/cleanup-path.ts"

const DOCTOR_CHECK_TIMEOUT_MS = 60_000
const AUTO_CLEANUP_TIMEOUT_MS = 75_000

class DoctorTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`)
    this.name = "DoctorTimeoutError"
  }
}

async function runWithTimeout<T>(
  label: string,
  timeoutMs: number,
  task: () => Promise<T>
): Promise<T> {
  const start = Date.now()
  debugLog("doctor", `Starting ${label} (timeout ${timeoutMs}ms)`)
  let timerId: ReturnType<typeof setTimeout> | undefined
  try {
    const timerPromise = new Promise<never>((_, reject) => {
      timerId = setTimeout(() => reject(new DoctorTimeoutError(label, timeoutMs)), timeoutMs)
    })
    const taskPromise = task()
    return await Promise.race([taskPromise, timerPromise])
  } finally {
    if (timerId) clearTimeout(timerId)
    const elapsed = Date.now() - start
    debugLog("doctor", `${label} finished after ${elapsed}ms`)
  }
}

// ─── Auto-fix logic ─────────────────────────────────────────────────────────

async function fixStaleConfigs(results: CheckResult[]): Promise<void> {
  const staleConfigs = results.filter(
    (r) =>
      r.name.endsWith("config sync") &&
      r.status === "warn" &&
      (r.detail.includes(" missing:") || r.detail.includes("outdated (no --agent)"))
  )
  if (staleConfigs.length === 0) return
  console.log(`  ${BOLD}Auto-fixing stale configs...${RESET}\n`)
  // Scope this hook repair to agents; the cleanup LaunchAgent is repaired after auto-cleanup.
  // --no-doctor: this doctor run already owns diagnostics, so don't nest another.
  const proc = Bun.spawn(
    [
      process.execPath,
      "run",
      join(SWIZ_ROOT, "index.ts"),
      "install",
      ...AGENTS.map((a) => `--${a.id}`),
      "--no-doctor",
    ],
    { stdout: "inherit", stderr: "inherit" }
  )
  await proc.exited
  if (proc.exitCode === 0) {
    console.log(`  ${GREEN}✓ Configs updated successfully${RESET}\n`)
  } else {
    console.log(`  ${RED}✗ Install failed (exit ${proc.exitCode})${RESET}\n`)
  }
}

async function fixMissingConfigs(): Promise<void> {
  const missingConfigPaths = await findMissingConfigScriptPaths()
  if (missingConfigPaths.length === 0) return
  console.log(`  ${BOLD}Registering missing config scripts...${RESET}\n`)
  const regResult = await fixMissingConfigScripts(missingConfigPaths)
  for (const item of regResult.registered) {
    console.log(`  ${GREEN}✓${RESET} Registered stub: ${displayPath(item.path)}`)
  }
  for (const item of regResult.failed) {
    console.log(`  ${RED}✗${RESET} Failed to register ${displayPath(item.path)}: ${item.error}`)
  }
  if (regResult.registered.length > 0) console.log()
}

async function fixInvalidSkills(entries: InvalidSkillEntry[]): Promise<void> {
  if (entries.length === 0) return
  console.log(`  ${BOLD}Auto-fixing invalid skill entries...${RESET}\n`)
  const r = await fixInvalidSkillEntries(entries)
  for (const item of r.generated) {
    console.log(
      `  ${GREEN}✓${RESET} ${item.name}: generated default ${displayPath(item.skillPath)}`
    )
  }
  for (const item of r.nameFixed) {
    console.log(
      `  ${GREEN}✓${RESET} ${item.name}: updated name "${item.oldName}" → "${item.name}" in ${displayPath(item.skillPath)}`
    )
  }
  for (const item of r.failed) {
    console.log(
      `  ${RED}✗${RESET} ${item.name}: could not fix ${displayPath(item.originalDir)} (${item.error})`
    )
  }
  if (r.generated.length > 0 || r.nameFixed.length > 0) {
    console.log()
  }
}

async function fixCodexHookSources(results: CheckResult[]): Promise<void> {
  for (const directory of codexHookDirectories()) {
    const check = results.find((result) => result.name === codexHookCheckName(directory))
    if (!check || check.status === "fail") continue
    // A stale-config install can create hooks.json alongside an inline-only configuration.
    if (check.status !== "warn" && !hasStaleConfigWarnings(results)) continue
    const repaired = await repairCodexHookSources(directory)
    if (repaired.changed) {
      const total = repaired.moved + repaired.duplicates
      const review = repaired.moved ? " Review moved hooks in /hooks." : ""
      console.log(
        `  ${GREEN}✓${RESET} Consolidated ${total} Codex hook handler(s) in ${join(directory, "hooks.json")} (${repaired.moved} moved, ${repaired.duplicates} duplicates removed). Saved .bak backups. Reload Codex.${review}\n`
      )
    }
  }
}

/** Only an explicit doctor --fix may change the OpenAI plugin cache. */
async function fixCodexPluginTimeout(results: CheckResult[]): Promise<void> {
  if (!needsCodexPluginTimeoutRepair(results)) return
  const path = await repairCodexPluginTimeout()
  if (path) {
    console.log(
      `  ${GREEN}✓${RESET} Capped OpenAI Codex plugin SessionEnd timeouts at ${CODEX_SESSION_END_MAX_SEC}s. Saved ${path}.bak. Reload Codex and review all codex@openai-codex hooks in /hooks.\n`
    )
  }
}

async function runCodexHookDoctor(
  args: string[],
  repair: typeof fixCodexHookSources
): Promise<void> {
  if (args.some((arg) => !["--codex-hooks", "--fix", "--verbose"].includes(arg))) {
    throw new Error("Usage: swiz doctor --codex-hooks [--fix] [--verbose]")
  }
  console.log(`\n  ${BOLD}swiz doctor --codex-hooks${RESET}\n`)
  const checks = [codexHookSourcesCheck, codexPluginTimeoutCheck]
  let report = await collectDoctorChecks(false, checks)
  const fix = args.includes("--fix")
  if (fix && report.results.some((r) => r.status === "warn")) {
    if (hasCodexHookSourceWarnings(report.results)) await repair(report.results)
    await fixCodexPluginTimeout(report.results)
    report = await collectDoctorChecks(false, checks)
  }
  printDoctorReport(report, args.includes("--verbose"))
  const problem = report.results.find((r) => r.status === "fail" || (fix && r.status === "warn"))
  if (problem) throw new Error(`${problem.name}: ${problem.detail}`)
}

async function fixCleanupLaunchAgent(results: CheckResult[]): Promise<void> {
  if (!needsCleanupLaunchAgentRepair(results)) return
  const action = await installCleanupLaunchAgent(false)
  if (action !== "unsupported") {
    console.log(`  ${GREEN}✓${RESET} Cleanup LaunchAgent ready (on load and every 24 hours)\n`)
  }
}

interface AutoFixDependencies {
  fixCodexHookSources: typeof fixCodexHookSources
  fixCleanupLaunchAgent: typeof fixCleanupLaunchAgent
  fixStaleConfigs: typeof fixStaleConfigs
  replaceAgentHooksWithSwiz: typeof replaceAgentHooksWithSwiz
  autoCleanup: typeof autoCleanup
}

function singleLineHookText(value: string): string {
  const printable = Array.from(value, (character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127 ? " " : character
  }).join("")
  return printable.replace(/\s+/g, " ").trim()
}

function hookTextPreview(value: string, maxLength: number): string {
  const text = singleLineHookText(value)
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`
}

function reportRetainedHooks(replacement: AggressiveHookReplacement, verbose: boolean): void {
  for (const hook of replacement.retainedHooks ?? []) {
    const matcher = hook.matcher ? ` matcher=${JSON.stringify(hook.matcher)}` : ""
    const state = hook.enabled ? "enabled" : "disabled"
    const trust = hook.trustStatus ?? (hook.isManaged ? "managed" : "untrusted")
    const status = hook.statusMessage ? ` — ${hookTextPreview(hook.statusMessage, 160)}` : ""
    console.log(
      `      ${YELLOW}↳${RESET} ${hook.eventName} ${hook.handlerType}${matcher} [${trust}, ${state}]${status}`
    )
    console.log(`        ${DIM}source: ${hook.sourcePath}${RESET}`)
    if (verbose && hook.command) {
      console.log(`        ${DIM}command: ${hookTextPreview(hook.command, 320)}${RESET}`)
    }
  }
}

function reportAggressiveHookReplacement(
  replacements: AggressiveHookReplacement[],
  verbose: boolean
): void {
  console.log(`  ${BOLD}Replacing all agent hooks with swiz hooks...${RESET}\n`)
  for (const replacement of replacements) {
    if (replacement.compatibilityWarning) {
      console.log(
        `    ${YELLOW}${replacement.agentName}: ${replacement.compatibilityWarning}${RESET}`
      )
      if (replacement.cleanedSourceCount === 0) continue
    }
    console.log(
      `  ${GREEN}✓${RESET} ${replacement.agentName}: removed ${replacement.removedHookCount} hook(s) from ${replacement.cleanedSourceCount} source(s), installed ${replacement.installedHookCount} swiz hook(s)`
    )
    if (replacement.retainedHookCount > 0) {
      console.log(
        `    ${YELLOW}Retained ${replacement.retainedHookCount} managed, plugin, or session hook(s): ${replacement.retainedHookSources.join(", ")}${RESET}`
      )
      reportRetainedHooks(replacement, verbose)
    } else if (!replacement.hookDiscoveryComplete) {
      console.log(
        `    ${DIM}Codex runtime hook audit unavailable; use /hooks to inspect managed, plugin, and session hooks.${RESET}`
      )
    }
  }
  console.log()
}

function hasStaleConfigWarnings(results: CheckResult[]): boolean {
  return results.some(
    (result) =>
      result.name.endsWith("config sync") &&
      result.status === "warn" &&
      (result.detail.includes(" missing:") || result.detail.includes("outdated (no --agent)"))
  )
}

async function fixAndReportSkillConflicts(ctx: AutoFixContext): Promise<void> {
  const messages = await fixSkillConflicts(ctx.skillConflicts, ctx.fix)
  if (messages.length === 0) return
  console.log(`  ${BOLD}Skill conflicts detected${RESET}. Removing overridden versions...\n`)
  for (const message of messages) console.log(`  ${GREEN}✓${RESET} ${message}`)
  console.log()
}

async function fixAndReportCategoryFields(): Promise<void> {
  const result = await removeInvalidCategoryFields()
  if (result.cleaned.length === 0) return
  console.log(`  ${BOLD}Removing invalid category fields from skills...${RESET}\n`)
  for (const skillName of result.cleaned) {
    console.log(`  ${GREEN}✓${RESET} ${skillName}: removed category field`)
  }
  for (const item of result.failed) {
    console.log(`  ${RED}✗${RESET} ${item.skill}: could not clean (${item.error})`)
  }
  console.log()
}

function reportPluginCacheMessage(message: string): void {
  if (message.startsWith("Restart ")) {
    console.log(`  ${DIM}${message}${RESET}`)
  } else if (message.includes(": copied") || message.includes(": updated")) {
    console.log(`  ${GREEN}✓${RESET} ${message}`)
  } else {
    console.log(`  ${RED}✗${RESET} ${message}`)
  }
}

async function fixAndReportPluginCache(ctx: AutoFixContext): Promise<void> {
  const messages = await fixStalePluginCache(ctx.pluginCacheInfos)
  if (messages.length === 0) return
  console.log(`  ${BOLD}Syncing plugin cache...${RESET}\n`)
  for (const message of messages) reportPluginCacheMessage(message)
  console.log()
}

async function runAutoCleanup(dependencies: AutoFixDependencies): Promise<void> {
  try {
    await runWithTimeout("auto-cleanup", AUTO_CLEANUP_TIMEOUT_MS, dependencies.autoCleanup)
  } catch (error) {
    const message =
      error instanceof DoctorTimeoutError
        ? `  ${YELLOW}Warning: auto-cleanup timed out after ${AUTO_CLEANUP_TIMEOUT_MS}ms${RESET}`
        : `  ${YELLOW}Warning: auto-cleanup failed: ${error}${RESET}`
    stderrLog("auto-cleanup", message)
  }
}

async function applyDoctorFixes(
  ctx: AutoFixContext,
  dependencies: AutoFixDependencies
): Promise<void> {
  if (!ctx.aggressive) await dependencies.fixStaleConfigs(ctx.results)
  await dependencies.fixCodexHookSources(ctx.results)
  await fixCodexPluginTimeout(ctx.results)
  await fixMissingConfigs()
  await fixAndReportSkillConflicts(ctx)
  await fixInvalidSkills(ctx.invalidSkillEntries)
  await fixAndReportCategoryFields()
  await fixAndReportPluginCache(ctx)
  await runAutoCleanup(dependencies)
  // RunAtLoad can start cleanup immediately, so finish this command's cleanup first.
  await dependencies.fixCleanupLaunchAgent(ctx.results)
}

function hasCodexHookSourceWarnings(results: CheckResult[]): boolean {
  return results.some((r) => r.name.startsWith("Codex hook sources (") && r.status === "warn")
}

function reportAvailableFixes(ctx: AutoFixContext): void {
  const fixables = [
    hasCodexHookSourceWarnings(ctx.results) ? "conflicting Codex hook sources" : null,
    needsCodexPluginTimeoutRepair(ctx.results)
      ? "OpenAI Codex plugin timeout above the limit"
      : null,
    hasStaleConfigWarnings(ctx.results) ? "stale configs" : null,
    needsCleanupLaunchAgentRepair(ctx.results) ? "cleanup LaunchAgent issues" : null,
    ctx.invalidSkillEntries.length > 0 ? "invalid skill entries" : null,
    ctx.pluginCacheInfos.length > 0 ? "stale plugin cache" : null,
  ].filter((value): value is string => value !== null)
  if (fixables.length > 0) {
    console.log(`  ${YELLOW}${fixables.join(" and ")} detected. Run: swiz doctor --fix${RESET}\n`)
  }
}

async function handleAutoFixes(
  ctx: AutoFixContext,
  dependencies: AutoFixDependencies
): Promise<void> {
  if (ctx.aggressive) {
    const replacements = await dependencies.replaceAgentHooksWithSwiz()
    reportAggressiveHookReplacement(replacements, ctx.verbose)
    if (!ctx.fix) return
  }
  if (ctx.fix) return applyDoctorFixes(ctx, dependencies)
  reportAvailableFixes(ctx)
}

export interface PostInstallDoctorOptions {
  /** Scoped agent recovery must not register scripts belonging to other agents. */
  repairMissingScripts?: boolean
  /** False when the install did not target Codex, so its hook files stay untouched. */
  repairCodexHooks?: boolean
  allChecks?: DiagnosticCheck[]
  fixCodexHookSources?: typeof fixCodexHookSources
}

/**
 * Run the full doctor after `swiz install` and repair the problems install owns:
 * conflicting Codex hook sources and config-referenced scripts that are missing.
 * Skill, plugin-cache, and session cleanup repairs stay behind `swiz doctor --fix`
 * because they trash user-owned files.
 */
export async function runPostInstallDoctor(options: PostInstallDoctorOptions = {}): Promise<void> {
  const allChecks = options.allChecks ?? DIAGNOSTIC_CHECKS
  const fixCodex = options.fixCodexHookSources ?? fixCodexHookSources
  try {
    await runWithTimeout("post-install doctor", DOCTOR_CHECK_TIMEOUT_MS, async () => {
      console.log(`  ${BOLD}Post-install doctor:${RESET}\n`)
      let collected = await collectDoctorChecks(false, allChecks)
      const repairCodex =
        options.repairCodexHooks !== false && hasCodexHookSourceWarnings(collected.results)
      const missingScripts =
        options.repairMissingScripts !== false && (await findMissingConfigScriptPaths()).length > 0
      if (repairCodex) await fixCodex(collected.results)
      if (missingScripts) await fixMissingConfigs()
      if (repairCodex || missingScripts) collected = await collectDoctorChecks(false, allChecks)
      printDoctorReport(collected, false)
      reportAvailableFixes({ fix: false, aggressive: false, verbose: false, ...collected })
    })
  } catch (error) {
    // Hooks are already written; a slow or broken check must not fail the install.
    stderrLog(
      "post-install doctor",
      `  ${YELLOW}Warning: post-install doctor did not finish: ${error}${RESET}\n`
    )
  }
}

/** Best-effort daemon notification after fixing issues (similar to settings write). */
async function notifyDaemon(jsonOutput: boolean): Promise<void> {
  if (await isDaemonReady()) {
    if (!jsonOutput) console.log("  Daemon notified of changes.")
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ─── Command ────────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════

export interface DoctorCommandOptions {
  codexCleanupRuntime?: CodexProcessRuntime
  fixCodexHookSources?: typeof fixCodexHookSources
  fixCleanupLaunchAgent?: typeof fixCleanupLaunchAgent
  allChecks?: DiagnosticCheck[]
  fixLowDisk?: typeof fixLowDisk
  autoCleanup?: typeof autoCleanup
  fixStaleConfigs?: typeof fixStaleConfigs
  replaceAgentHooksWithSwiz?: typeof replaceAgentHooksWithSwiz
  notifyDaemon?: typeof notifyDaemon
}

function resolveAutoFixDependencies(options: DoctorCommandOptions = {}): AutoFixDependencies {
  return {
    fixCodexHookSources: options.fixCodexHookSources ?? fixCodexHookSources,
    fixCleanupLaunchAgent: options.fixCleanupLaunchAgent ?? fixCleanupLaunchAgent,
    fixStaleConfigs: options.fixStaleConfigs ?? fixStaleConfigs,
    replaceAgentHooksWithSwiz: options.replaceAgentHooksWithSwiz ?? replaceAgentHooksWithSwiz,
    autoCleanup: options.autoCleanup ?? autoCleanup,
  }
}

const writeStdout = (chunk: string | Uint8Array) => void process.stdout.write(chunk)

export const doctorCommand: Command<DoctorCommandOptions> = {
  name: "doctor",
  description: "Check environment health, fix issues, and clean up old session data",
  usage:
    "swiz doctor [--fix] [--aggressive] [--verbose] | swiz doctor --codex-hooks [--fix] | swiz doctor clean [--older-than <time>] [--dry-run] | swiz doctor disk [--fix]",
  options: [
    {
      flags: "--fix",
      description:
        "Repair Codex hooks, OpenAI plugin timeouts, stale configs, and the cleanup LaunchAgent. Below 5 GiB free, run disk --fix first (macOS)",
    },
    {
      flags: "--codex-hooks",
      description:
        "Check Codex hook sources and OpenAI plugin SessionEnd timeouts. Add --fix to repair",
    },
    {
      flags: "--aggressive",
      description: "Replace writable hook layers with swiz hooks and report retained sources",
    },
    { flags: "--verbose", description: "Show every diagnostic row instead of grouped summaries" },
    {
      flags: "disk",
      description:
        "List what automatic disk relief would remove. Add --fix to delete it permanently now (macOS)",
    },
    { flags: "--clean", description: "Alias for swiz doctor clean" },
    {
      flags: "clean",
      description:
        "Clean old/excess sessions and backups; sessions changed in the last 3h are kept",
    },
    {
      flags: "--older-than <time>",
      description: "Cleanup window (default: 30d; newest 50 per project; last 3h always protected)",
    },
    { flags: "--task-older-than <time>", description: "Separate window for task files" },
    { flags: "--project <name>", description: "Filter by project name or path" },
    { flags: "--dry-run", description: "Show what would be removed without trashing" },
    {
      flags: "--force",
      description: "Quit Codex and stop its processes before cleanup (clean only)",
    },
    {
      flags: "--skip-trash",
      description: "Hard delete instead of moving to Trash (skips .bak backups)",
    },
  ],
  async run(args, options) {
    if (args.includes("--codex-hooks")) {
      return runWithTimeout("Codex hook checks", DOCTOR_CHECK_TIMEOUT_MS, () =>
        runCodexHookDoctor(args, options?.fixCodexHookSources ?? fixCodexHookSources)
      )
    }
    if (args[0] === "disk") {
      const { runDiskDoctor } = await import("./doctor/disk.ts")
      return runDiskDoctor(args.slice(1), writeStdout)
    }
    if (args[0] === "clean" || args[0] === "--clean") {
      await runCleanupCommand(args.slice(1), options?.codexCleanupRuntime)
      return
    }
    if (args.includes("--fix")) {
      // Outside the time limit below, because freeing space can take minutes.
      const relieve = options?.fixLowDisk ?? (await import("./doctor/disk.ts")).fixLowDisk
      await relieve(writeStdout)
    }
    await runWithTimeout("diagnostic checks", DOCTOR_CHECK_TIMEOUT_MS, () =>
      runDoctorChecks(args, {
        allChecks: options?.allChecks ?? DIAGNOSTIC_CHECKS,
        handleAutoFixes: (context) => handleAutoFixes(context, resolveAutoFixDependencies(options)),
        notifyDaemon: options?.notifyDaemon ?? notifyDaemon,
      })
    )
  },
}
