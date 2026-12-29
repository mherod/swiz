import { getAgentSettingsPath } from "../agent-paths.ts"
import { AGENTS, getAgentByFlag, hasAnyAgentFlag } from "../agents.ts"
import { DIM, GREEN, RED, RESET, YELLOW } from "../ansi.ts"
import { getHomeDirOrNull } from "../home.ts"
import { loadAllPlugins, pluginErrorHint, pluginResultsToJson } from "../plugins.ts"
import {
  pauseSessionstartSelfHeal,
  setAgentSelfHealEnabled,
} from "../sessionstart-self-heal-state.ts"
import { readProjectSettings, writeProjectSettings } from "../settings.ts"
import { HOOKS_DIR } from "../swiz-hook-commands.ts"
import type { Command } from "../types.ts"
import { DAEMON_PORT } from "./daemon/daemon-admin.ts"
import { runPostInstallDoctor } from "./doctor.ts"
import { installAgent } from "./install/agent-helpers.ts"
import {
  type CleanupAgentOptions,
  installCleanupLaunchAgent,
  uninstallCleanupLaunchAgent,
} from "./install/cleanup-agent.ts"
import {
  installDaemonForCli,
  installDaemonLaunchAgent,
  uninstallDaemonForCli,
  uninstallDaemonLaunchAgent,
} from "./install/daemon-helpers.ts"
import type { InstallRunOptions } from "./install/types.ts"
import {
  installSwizAsMcpServer,
  MCP_MANAGED_AGENT_IDS,
  uninstallSwizAsMcpServer,
} from "./manage.ts"
import { uninstallSwizFromAgents } from "./uninstall.ts"

export { installDaemonLaunchAgent, uninstallDaemonLaunchAgent }

import {
  installMergeTool,
  installStatusLine,
  uninstallMergeTool,
  uninstallStatusLine,
} from "./install/optional-helpers.ts"
import { ensureShimInstallation, getShimPath, uninstallShimInstallation } from "./shim.ts"

// ─── Command Helpers ─────────────────────────────────────────────────────────

function checkBunAvailable(): boolean {
  try {
    const proc = Bun.spawnSync([process.execPath, "--version"])
    return proc.exitCode === 0
  } catch {
    return false
  }
}

function parseInstallRunOptions(args: string[], homeDir: string | null): InstallRunOptions {
  const jsonOutput = args.includes("--json")
  const daemon = args.includes("--daemon")
  const portIdx = args.indexOf("--port")
  const rawPort = portIdx !== -1 ? Number(args[portIdx + 1]) : Number.NaN
  const daemonPort = daemon && Number.isFinite(rawPort) ? rawPort : DAEMON_PORT

  const mcpOnly = args.includes("--mcp") || args.includes("--mcp-only")

  return {
    jsonOutput,
    dryRun: jsonOutput || args.includes("--dry-run"),
    uninstall: args.includes("--uninstall"),
    mergeTool: args.includes("--merge-tool"),
    statusLine: args.includes("--status-line"),
    daemon,
    daemonPort,
    mcpOnly,
    hooksOnly: args.includes("--hooks-only"),
    targets: getAgentByFlag(args).map((agent) => ({
      ...agent,
      settingsPath: homeDir ? getAgentSettingsPath(agent.id, homeDir) : agent.settingsPath,
    })),
  }
}

/** True when `install --uninstall` should remove every swiz integration (no scope flags). */
function isFullUninstall(args: string[], opts: InstallRunOptions): boolean {
  return (
    opts.uninstall &&
    !opts.mergeTool &&
    !opts.statusLine &&
    !opts.daemon &&
    !opts.mcpOnly &&
    !opts.hooksOnly &&
    !hasAnyAgentFlag(args)
  )
}

/** True when the invocation targets one integration rather than the whole install. */
function isScopedInvocation(args: string[], opts: InstallRunOptions): boolean {
  return (
    opts.jsonOutput ||
    opts.mergeTool ||
    opts.statusLine ||
    opts.daemon ||
    opts.mcpOnly ||
    opts.hooksOnly ||
    hasAnyAgentFlag(args)
  )
}

function shouldInstallHooks(args: string[], opts: InstallRunOptions): boolean {
  if (opts.mcpOnly) return false
  return (!opts.mergeTool && !opts.daemon) || hasAnyAgentFlag(args)
}

async function runCleanupAgentStep(
  args: string[],
  opts: InstallRunOptions,
  options: CleanupAgentOptions
): Promise<void> {
  // Scoped installs/uninstalls must not change this user-wide maintenance job.
  if (isScopedInvocation(args, opts)) return
  const action = opts.uninstall
    ? await uninstallCleanupLaunchAgent(opts.dryRun, options)
    : await installCleanupLaunchAgent(opts.dryRun, options)
  if (action === "unsupported") return
  const detail =
    action === "unchanged" ? "no changes needed" : `${opts.dryRun ? "would " : ""}${action}`
  console.log(`  Cleanup LaunchAgent: ${detail} (on load and every 24 hours)\n`)
}

function getScopedMcpTargets(
  args: string[],
  opts: InstallRunOptions
): Array<(typeof MCP_MANAGED_AGENT_IDS)[number]> {
  if (!hasAnyAgentFlag(args)) return MCP_MANAGED_AGENT_IDS

  const targetIds = new Set(opts.targets.map((agent) => agent.id as string))
  return MCP_MANAGED_AGENT_IDS.filter((agentId) => targetIds.has(agentId))
}

async function runOptionalInstallSteps(opts: InstallRunOptions): Promise<void> {
  if (opts.mergeTool) await installMergeTool(opts.dryRun)
  if (opts.statusLine) await installStatusLine(opts.dryRun)
  if (opts.daemon) await installDaemonForCli(opts.daemonPort, opts.dryRun)
}

async function installShellShimStep(args: string[], opts: InstallRunOptions): Promise<void> {
  if (!shouldInstallHooks(args, opts) || isScopedInvocation(args, opts)) return
  const home = getHomeDirOrNull()
  if (!home) return
  const result = await ensureShimInstallation({
    home,
    shell: process.env.SHELL ?? "",
    shimPath: getShimPath(),
    dryRun: opts.dryRun,
  })
  if (result.changedProfiles.length === 0) return
  console.log(`  Shell shim:`)
  for (const path of result.changedProfiles) {
    console.log(`    ${GREEN}${opts.dryRun ? "+" : "✓"}${RESET} ${path}`)
  }
  console.log()
}

async function uninstallShellShimStep(args: string[], opts: InstallRunOptions): Promise<void> {
  if (!isFullUninstall(args, opts)) return
  const home = getHomeDirOrNull()
  if (!home) return
  const result = await uninstallShimInstallation({ home, dryRun: opts.dryRun })
  if (result.changedProfiles.length === 0) return
  console.log(`  Shell shim:`)
  for (const path of result.changedProfiles) {
    console.log(`    ${YELLOW}${opts.dryRun ? "-" : "✗"}${RESET} ${path}`)
  }
  console.log()
}

async function installSwizMcpServerStep(args: string[], opts: InstallRunOptions): Promise<void> {
  if (!shouldInstallMcp(args, opts)) return
  const home = getHomeDirOrNull()
  if (!home) return
  const targets = getScopedMcpTargets(args, opts)
  if (targets.length === 0) return
  const { updated, skipped, disabledBrowserServers } = await installSwizAsMcpServer(
    targets,
    home,
    false,
    opts.dryRun,
    !opts.mcpOnly
  )
  reportCodexBrowserPolicy(disabledBrowserServers, opts.dryRun)
  if (updated.length === 0 && skipped.length === 0) return
  console.log(`  MCP server "swiz":`)
  for (const entry of updated) {
    console.log(`    ${GREEN}${opts.dryRun ? "+" : "✓"}${RESET} ${entry}`)
  }
  for (const entry of skipped) {
    console.log(`    ${DIM}· ${entry} (already registered)${RESET}`)
  }
  console.log()
}

function reportCodexBrowserPolicy(disabled: string[], dryRun: boolean): void {
  if (disabled.length === 0) return
  console.log(
    `    ${dryRun ? "Would disable" : "Disabled"} Codex browser MCP servers: ${disabled.join(", ")}`
  )
  if (!dryRun) console.log("    Restart Codex to load the updated MCP configuration.")
}

function shouldInstallMcp(args: string[], opts: InstallRunOptions): boolean {
  return !opts.hooksOnly && (shouldInstallHooks(args, opts) || !!opts.mcpOnly)
}

async function uninstallSwizMcpServerStep(args: string[], opts: InstallRunOptions): Promise<void> {
  if (opts.hooksOnly) return
  if (!isFullUninstall(args, opts) && !hasAnyAgentFlag(args) && !opts.mcpOnly) return
  const home = getHomeDirOrNull()
  if (!home) return
  const targets = getScopedMcpTargets(args, opts)
  if (targets.length === 0) return
  const { removed } = await uninstallSwizAsMcpServer(targets, home, false, opts.dryRun)
  if (removed.length === 0) return
  console.log(`  MCP server "swiz":`)
  for (const entry of removed) {
    console.log(`    ${YELLOW}${opts.dryRun ? "-" : "✗"}${RESET} ${entry}`)
  }
  console.log()
}

async function runOptionalUninstallSteps(args: string[], opts: InstallRunOptions): Promise<void> {
  const all = isFullUninstall(args, opts)
  // Tear down daemon first — it holds hot-reloaded hook modules in memory.
  if (all || opts.daemon) await uninstallDaemonForCli(opts.dryRun)
  if (all || opts.mergeTool) await uninstallMergeTool(opts.dryRun)
  if (all || opts.statusLine) await uninstallStatusLine(opts.dryRun)
}

function logPluginResults(
  pluginResults: Awaited<ReturnType<typeof loadAllPlugins>>,
  jsonOutput: boolean
): boolean {
  if (jsonOutput) {
    console.log(JSON.stringify(pluginResultsToJson(pluginResults), null, 2))
    return true
  }

  console.log(`  Plugins:`)
  for (const result of pluginResults) {
    if (result.errorCode) {
      console.log(`    ${YELLOW}⚠ ${result.name}${RESET} (${pluginErrorHint(result.errorCode)})`)
      continue
    }

    const hookCount = result.hooks.reduce((n, g) => n + g.hooks.length, 0)
    console.log(`    ${GREEN}✓${RESET} ${result.name} (${hookCount} hook(s))`)
  }
  console.log()
  return false
}

async function processPluginOutput(cwd: string, jsonOutput: boolean): Promise<boolean> {
  const projectSettings = await readProjectSettings(cwd)
  if (projectSettings?.plugins?.length) {
    const pluginResults = await loadAllPlugins(projectSettings.plugins, cwd)
    return logPluginResults(pluginResults, jsonOutput)
  }

  if (jsonOutput) {
    console.log("[]")
    return true
  }

  return false
}

async function installHooksForTargets(args: string[], opts: InstallRunOptions): Promise<boolean> {
  if (!shouldInstallHooks(args, opts)) return false

  console.log(`  Hooks: ${HOOKS_DIR}`)
  console.log(`  Agents: ${opts.targets.map((a) => a.name).join(", ")}\n`)

  const shouldReturn = await processPluginOutput(process.cwd(), opts.jsonOutput)
  if (shouldReturn) return true

  for (const agent of opts.targets) {
    await installAgent(agent, opts.dryRun)
    if (!opts.dryRun && agent.hooksConfigurable) await setAgentSelfHealEnabled(agent.id, true)
  }
  return false
}

async function uninstallHooksForTargets(args: string[], opts: InstallRunOptions): Promise<void> {
  if (!isFullUninstall(args, opts) && !hasAnyAgentFlag(args) && !opts.hooksOnly) return

  console.log(`  Hooks: ${HOOKS_DIR}`)
  console.log(`  Agents: ${opts.targets.map((a) => a.name).join(", ")}\n`)

  await uninstallSwizFromAgents(opts.targets, opts.dryRun)
  if (!opts.dryRun) {
    for (const agent of opts.targets) await setAgentSelfHealEnabled(agent.id, false)
  }
}

const MANAGED_PROJECT_HOOK_EVENTS = ["commitMsg", "preCommit", "prePush"]

export async function installProjectHooks(cwd: string, dryRun: boolean): Promise<void> {
  const settings = await readProjectSettings(cwd)
  if (!settings) return

  const existingEvents = new Set((settings.hooks ?? []).map((g) => g.event))
  const missingEvents = MANAGED_PROJECT_HOOK_EVENTS.filter((e) => !existingEvents.has(e))

  if (missingEvents.length === 0) {
    console.log(`  ${DIM}Project hooks: already configured in .swiz/config.json${RESET}\n`)
    return
  }

  if (dryRun) {
    console.log(
      `  ${GREEN}+ Project hooks: add ${missingEvents.join(", ")} to .swiz/config.json${RESET}\n`
    )
    return
  }

  const newHooks = [...(settings.hooks ?? [])]
  for (const event of missingEvents) {
    newHooks.push({ event, hooks: [] })
  }

  await writeProjectSettings(cwd, { hooks: newHooks })
  console.log(
    `  ${GREEN}✓${RESET} Project hooks configured in .swiz/config.json (${missingEvents.join(", ")})\n`
  )
}

export async function uninstallProjectHooks(cwd: string, dryRun: boolean): Promise<void> {
  const settings = await readProjectSettings(cwd)
  if (!settings?.hooks?.length) return

  const pruned = settings.hooks.filter(
    (g) =>
      g.hooks.length > 0 ||
      g.matcher !== undefined ||
      !MANAGED_PROJECT_HOOK_EVENTS.includes(g.event)
  )
  const removedCount = settings.hooks.length - pruned.length

  if (removedCount === 0) {
    console.log(`  ${DIM}Project hooks: no managed empty groups to remove${RESET}\n`)
    return
  }

  if (dryRun) {
    console.log(
      `  ${YELLOW}- Project hooks: remove ${removedCount} empty managed group(s) from .swiz/config.json${RESET}\n`
    )
    return
  }

  await writeProjectSettings(cwd, { hooks: pruned })
  console.log(
    `  ${YELLOW}✗${RESET} Project hooks: removed ${removedCount} managed group(s) from .swiz/config.json\n`
  )
}

// ─── Entry Point ─────────────────────────────────────────────────────────────

export interface InstallCommandOptions {
  bunAvailable?: () => boolean
  homeDir?: string | null
  cleanupAgentOptions?: CleanupAgentOptions
  postInstallDoctor?: typeof runPostInstallDoctor
}

function assertBunAvailable(bunAvailable: () => boolean): void {
  if (bunAvailable()) return
  throw new Error(
    `\n  ${RED}✗ bun is not installed or not on PATH.${RESET}\n` +
      `  swiz hooks require bun to run. Install it first:\n\n` +
      `    curl -fsSL https://bun.sh/install | bash`
  )
}

async function runUninstallMode(
  args: string[],
  opts: InstallRunOptions,
  cleanupOptions: CleanupAgentOptions
): Promise<void> {
  console.log(`\n  swiz install --uninstall${opts.dryRun ? " (dry run)" : ""}\n`)
  if (opts.mcpOnly) {
    await uninstallSwizMcpServerStep(args, opts)
    if (opts.dryRun) console.log("  No changes written.\n")
    return
  }
  await runCleanupAgentStep(args, opts, cleanupOptions)
  await runOptionalUninstallSteps(args, opts)
  await uninstallSwizMcpServerStep(args, opts)
  await uninstallShellShimStep(args, opts)
  await uninstallHooksForTargets(args, opts)
  const fullUninstall = isFullUninstall(args, opts)
  if (fullUninstall) await uninstallProjectHooks(process.cwd(), opts.dryRun)
  if (!opts.dryRun && fullUninstall) await pauseSessionstartSelfHeal()
  if (opts.dryRun) console.log("  No changes written.\n")
}

async function runInstallMode(
  args: string[],
  opts: InstallRunOptions,
  cleanupOptions: CleanupAgentOptions,
  postInstallDoctor: typeof runPostInstallDoctor
): Promise<void> {
  console.log(`\n  swiz install${opts.dryRun ? " (dry run)" : ""}\n`)
  if (opts.mcpOnly) {
    await installSwizMcpServerStep(args, opts)
    if (opts.dryRun) console.log("  No changes written.\n")
    return
  }
  await runOptionalInstallSteps(opts)
  if (!isScopedInvocation(args, opts)) await installProjectHooks(process.cwd(), opts.dryRun)
  await installSwizMcpServerStep(args, opts)
  await installShellShimStep(args, opts)
  if (await installHooksForTargets(args, opts)) return
  await runCleanupAgentStep(args, opts, cleanupOptions)
  if (opts.dryRun) console.log("  No changes written.\n")
  else if (shouldInstallHooks(args, opts) && !args.includes("--no-doctor")) {
    await postInstallDoctor({
      repairCodexHooks: opts.targets.some((a) => a.id === "codex"),
      repairMissingScripts: !isScopedInvocation(args, opts),
    })
  }
}

export const installCommand: Command<InstallCommandOptions> = {
  name: "install",
  description: "Install swiz hooks and global agent rules",
  usage: `swiz install [${AGENTS.map((a) => `--${a.id}`).join("] [")}] [--dry-run] [--json] [--mcp | --hooks-only] [--merge-tool] [--status-line] [--daemon [--port <n>]] [--no-doctor] [--uninstall]`,
  options: [
    ...AGENTS.map((a) => ({ flags: `--${a.id}`, description: `Install for ${a.name} only` })),
    { flags: "--dry-run", description: "Preview changes without writing to disk" },
    {
      flags: "--hooks-only",
      description: "Repair target hooks and global rules without MCP, shell, or project changes",
    },
    {
      flags: "--uninstall",
      description:
        "Remove all swiz integration (hooks, mergetool, status-line, daemon, cleanup); add flags below to limit scope",
    },
    {
      flags: "--mcp",
      description: "Install or uninstall only the swiz MCP server across target agents",
    },
    { flags: "--merge-tool", description: "Configure swiz as the global Git mergetool" },
    { flags: "--status-line", description: "Install swiz status-line into Claude Code settings" },
    { flags: "--daemon", description: "Install swiz daemon as a LaunchAgent (default port 7943)" },
    { flags: "--port <port>", description: "Port for daemon when using --daemon (default: 7943)" },
    { flags: "--json", description: "Output plugin status as JSON (implies --dry-run)" },
    {
      flags: "--no-doctor",
      description:
        "Skip the post-install doctor (by default it runs after hook installs and repairs Codex hook conflicts and missing config scripts)",
    },
    {
      flags: "(no flags)",
      description:
        "Install for all detected agents, schedule daily cleanup on macOS, then run the post-install doctor",
    },
  ],
  async run(args, dependencies = {}) {
    if (args.includes("--hooks-only") && (args.includes("--mcp") || args.includes("--mcp-only"))) {
      throw new Error("--hooks-only cannot be combined with --mcp")
    }
    const homeDir = dependencies.homeDir ?? getHomeDirOrNull()
    const opts = parseInstallRunOptions(args, homeDir)
    const cleanupOptions = { homeDir: homeDir ?? undefined, ...dependencies.cleanupAgentOptions }
    assertBunAvailable(dependencies.bunAvailable ?? checkBunAvailable)

    if (opts.uninstall) {
      await runUninstallMode(args, opts, cleanupOptions)
      return
    }
    await runInstallMode(
      args,
      opts,
      cleanupOptions,
      dependencies.postInstallDoctor ?? runPostInstallDoctor
    )
  },
}
