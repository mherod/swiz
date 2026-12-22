import { chmod, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { type AgentSettingsId, getAgentSettingsSearchPaths } from "../../../agent-paths.ts"
import { CONFIGURABLE_AGENTS } from "../../../agents.ts"
import { type HookGroup, isInlineHookDef, manifest } from "../../../manifest.ts"
import { HOOKS_DIR } from "../../../swiz-hook-commands.ts"
import { collectHookCommands, extractScriptPaths } from "../../../utils/config-commands.ts"
import { messageFromUnknownError } from "../../../utils/hook-json-helpers.ts"

async function readHookCommands(
  settingsPath: string,
  agent: (typeof CONFIGURABLE_AGENTS)[number]
): Promise<string[]> {
  const file = Bun.file(settingsPath)
  if (!(await file.exists())) return []
  let settings: Record<string, unknown>
  try {
    settings = (await file.json()) as Record<string, unknown>
  } catch {
    return []
  }
  const hooksRaw = agent.wrapsHooks
    ? ((settings.hooks as Record<string, unknown>) ?? {})
    : ((settings[agent.hooksKey] as Record<string, unknown>) ?? {})
  const hooks = typeof hooksRaw === "object" && !Array.isArray(hooksRaw) ? hooksRaw : {}
  return collectHookCommands(hooks)
}

/** Collect every hook command in the installed agent configs. */
export async function collectInstalledHookCommands(): Promise<string[]> {
  const commands: string[] = []
  for (const agent of CONFIGURABLE_AGENTS) {
    const agentId = agent.id as AgentSettingsId
    for (const settingsPath of getAgentSettingsSearchPaths(agentId)) {
      commands.push(...(await readHookCommands(settingsPath, agent)))
    }
  }
  return commands
}

export function countDispatchCommands(commands: string[]): number {
  return commands.filter((command) => command.includes("swiz dispatch")).length
}

/** Collect the deduplicated files behind file-based hooks. Inline hooks have none. */
export function collectHookFiles(groups: HookGroup[]): string[] {
  const files = groups.flatMap((group) =>
    group.hooks.flatMap((hook) => (isInlineHookDef(hook) ? [] : [hook.file]))
  )
  return [...new Set(files)]
}

/** Map each script file that must exist and be executable to where it is referenced. */
export function buildScriptPathSourceMap(commands: string[]): Map<string, "manifest" | "config"> {
  const pathSource = new Map<string, "manifest" | "config">()
  for (const file of collectHookFiles(manifest)) pathSource.set(join(HOOKS_DIR, file), "manifest")
  for (const path of commands.flatMap(extractScriptPaths)) {
    if (!pathSource.has(path)) pathSource.set(path, "config")
  }
  return pathSource
}

/** Return config-referenced script paths that do not exist on disk. */
export async function findMissingConfigScriptPaths(): Promise<string[]> {
  const configPaths = new Set((await collectInstalledHookCommands()).flatMap(extractScriptPaths))
  const missing: string[] = []
  for (const p of configPaths) {
    if (!(await Bun.file(p).exists())) missing.push(p)
  }
  return missing
}

export interface MissingScriptFixSuccess {
  path: string
}
export interface MissingScriptFixFailure {
  path: string
  error: string
}

/** Create minimal executable stub scripts for config-referenced paths that are missing. */
export async function fixMissingConfigScripts(paths: string[]): Promise<{
  registered: MissingScriptFixSuccess[]
  failed: MissingScriptFixFailure[]
}> {
  const registered: MissingScriptFixSuccess[] = []
  const failed: MissingScriptFixFailure[] = []
  const stub =
    "#!/usr/bin/env bun\n// Registered by swiz doctor --fix. Implement this hook script.\n"
  for (const p of paths) {
    try {
      await mkdir(dirname(p), { recursive: true })
      await Bun.write(p, stub)
      await chmod(p, 0o755)
      registered.push({ path: p })
    } catch (err: unknown) {
      failed.push({ path: p, error: messageFromUnknownError(err) })
    }
  }
  return { registered, failed }
}
