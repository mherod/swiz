import { join } from "node:path"
import { type HookGroup, manifest } from "../../../manifest.ts"
import { readProjectSettings, resolveProjectHooks } from "../../../settings.ts"
import { HOOKS_DIR } from "../../../swiz-hook-commands.ts"
import type { CheckResult, DiagnosticCheck } from "../types.ts"
import { collectHookFiles } from "./shared-scripts.ts"

const NAME = "Hook scripts"

interface HookScriptsOptions {
  groups?: HookGroup[]
  projectGroups?: HookGroup[]
  cwd?: string
}

async function findMissingManifestFiles(files: string[]): Promise<string[]> {
  const missing: string[] = []
  for (const file of files) {
    if (!(await Bun.file(join(HOOKS_DIR, file)).exists())) missing.push(file)
  }
  return missing.length > 0 ? [`${missing.length} missing: ${missing.join(", ")}`] : []
}

function describeFiles(files: string[], source: string): string[] {
  return files.length > 0 ? [`${files.length} ${source} hook file(s) found`] : []
}

/** Verify that hooks are registered and that every file-based hook exists. */
export async function checkHookScripts(options: HookScriptsOptions = {}): Promise<CheckResult> {
  const { groups = manifest, cwd = process.cwd() } = options
  const projectGroups = options.projectGroups ?? (await readProjectSettings(cwd))?.hooks ?? []

  const registered = groups.flatMap((group) => group.hooks).length
  if (registered === 0) {
    return { name: NAME, status: "fail", detail: "no hooks registered in the manifest" }
  }

  const manifestFiles = collectHookFiles(groups)
  const problems = [
    ...(await findMissingManifestFiles(manifestFiles)),
    ...resolveProjectHooks(projectGroups, cwd).warnings,
  ]
  if (problems.length > 0) return { name: NAME, status: "fail", detail: problems.join("; ") }

  const detail = [
    `${registered} hook registrations in manifest`,
    ...describeFiles(manifestFiles, "manifest"),
    ...describeFiles(collectHookFiles(projectGroups), "project"),
  ].join("; ")
  return { name: NAME, status: "pass", detail }
}

export const hookScriptsCheck: DiagnosticCheck = {
  name: "hook-scripts",
  run: () => checkHookScripts().then((r) => [r]),
}
