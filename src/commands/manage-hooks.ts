import { join, resolve } from "node:path"
import { inspectCodexHookSources, repairCodexHookSources } from "../codex-hook-config.ts"
import { getHomeDirOrNull } from "../home.ts"
import { canonicalizePath } from "../project-identity.ts"

export const HOOK_REPAIR_COMMAND = "swiz manage hooks repair --codex"

function parseHookArgs(args: string[]): {
  action: "validate" | "repair"
  project: boolean
  dryRun: boolean
} {
  const action = args[0] ?? "validate"
  if (action !== "validate" && action !== "repair")
    throw new Error("Usage: swiz manage hooks <validate|repair> --codex [--project] [--dry-run]")
  for (const flag of args.slice(1)) {
    if (!["--codex", "--project", "--dry-run"].includes(flag))
      throw new Error(`Unsupported hooks option: ${flag}; only Codex is supported`)
  }
  return { action, project: args.includes("--project"), dryRun: args.includes("--dry-run") }
}

export function codexHookHome(home?: string): string | null {
  if (home === undefined && process.env.CODEX_HOME)
    return canonicalizePath(resolve(process.env.CODEX_HOME))
  const base = home ?? getHomeDirOrNull()
  return base ? canonicalizePath(join(base, ".codex")) : null
}

export function codexProjectHookDirectory(cwd = process.cwd()): string {
  return canonicalizePath(join(cwd, ".codex"))
}

function formatHookRepair(
  result: Awaited<ReturnType<typeof repairCodexHookSources>>,
  dryRun: boolean
): string {
  const lines = [
    `${dryRun ? "Would move" : "Moved"} ${result.moved} hook handler(s) from config.toml into hooks.json.`,
  ]
  if (result.duplicates) {
    lines.push(`${dryRun ? "Would remove" : "Removed"} ${result.duplicates} duplicate handler(s).`)
  }
  for (const path of result.paths) {
    lines.push(`${dryRun ? "Would back up" : "Backed up"}: ${path}.bak`)
  }
  lines.push("Unrelated settings and existing trust records are retained.")
  lines.push(dryRun ? "No files changed." : "Reload Codex.")
  if (!dryRun && result.moved) lines.push("Review moved hooks in /hooks.")
  return lines.join("\n")
}

export async function manageHooks(
  args: string[],
  options: { home?: string; cwd?: string } = {}
): Promise<string> {
  const { action, project, dryRun } = parseHookArgs(args)
  const directory = project ? codexProjectHookDirectory(options.cwd) : codexHookHome(options.home)
  if (!directory) throw new Error("HOME is not set; cannot locate Codex configuration")
  if (action === "validate") {
    const sources = await inspectCodexHookSources(directory)
    if (sources.conflict)
      throw new Error(
        `Codex hook definitions use both ${sources.hooksPath} and ${sources.configPath}. Run: ${HOOK_REPAIR_COMMAND}${project ? " --project" : ""}`
      )
    return `Codex hook sources are valid (${directory}).`
  }
  const result = await repairCodexHookSources(directory, { dryRun })
  if (!result.changed)
    return `Codex hook sources already use one representation (${directory}); no changes.`
  return formatHookRepair(result, dryRun)
}
