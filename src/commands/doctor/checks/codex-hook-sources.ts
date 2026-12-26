import { inspectCodexHookSources } from "../../../codex-hook-config.ts"
import {
  codexHookHome,
  codexProjectHookDirectory,
  HOOK_REPAIR_COMMAND,
} from "../../manage-hooks.ts"
import type { CheckResult, DiagnosticCheck } from "../types.ts"

export function codexHookDirectories(): string[] {
  const user = codexHookHome()
  return [...new Set([...(user ? [user] : []), codexProjectHookDirectory()])]
}

export function codexHookCheckName(directory: string): string {
  return `Codex hook sources (${directory})`
}

export async function checkCodexHookSources(directory: string): Promise<CheckResult> {
  const name = codexHookCheckName(directory)
  try {
    const source = await inspectCodexHookSources(directory)
    if (source.conflict) {
      const project = directory !== codexHookHome()
      return {
        name,
        status: "warn",
        detail: `Codex is loading hooks from both ${source.hooksPath} and ${source.configPath}. Run swiz doctor --codex-hooks --fix to consolidate them with backups. Preview this layer with ${HOOK_REPAIR_COMMAND}${project ? " --project" : ""} --dry-run.`,
      }
    }
    return { name, status: "pass", detail: "No conflicting hook representations" }
  } catch (error) {
    return { name, status: "fail", detail: error instanceof Error ? error.message : String(error) }
  }
}

export const codexHookSourcesCheck: DiagnosticCheck = {
  name: "codex-hook-sources",
  async run() {
    return await Promise.all(codexHookDirectories().map(checkCodexHookSources))
  },
}
