import { stat } from "node:fs/promises"
import type { CheckResult, DiagnosticCheck } from "../types.ts"
import { whichExists } from "../utils.ts"
import {
  buildScriptPathSourceMap,
  collectInstalledHookCommands,
  countDispatchCommands,
} from "./shared-scripts.ts"

const NAME = "Installed config scripts"

/** Describe a config whose script files, if any, are all present and executable. */
function describeHealthyScripts(
  scriptCount: number,
  dispatchCount: number,
  swizPath: string | null
): CheckResult {
  if (scriptCount === 0 && dispatchCount === 0) {
    return { name: NAME, status: "warn", detail: "no hook commands installed — run: swiz install" }
  }
  // Installed commands exit quietly without swiz, so every hook would be skipped unnoticed.
  if (dispatchCount > 0 && !swizPath) {
    return {
      name: NAME,
      status: "warn",
      detail: `${dispatchCount} dispatch commands installed but swiz is not on PATH, so their hooks are skipped — run: bun link`,
    }
  }
  const parts: string[] = []
  if (dispatchCount > 0) parts.push(`${dispatchCount} dispatch commands run ${swizPath}`)
  if (scriptCount > 0)
    parts.push(`all ${scriptCount} executable scripts are present and executable`)
  return { name: NAME, status: "pass", detail: parts.join("; ") }
}

export async function checkInstalledConfigScripts(options: {
  commands: string[]
  swizPath: string | null
}): Promise<CheckResult> {
  const pathSource = buildScriptPathSourceMap(options.commands)
  const missing: string[] = []
  const notExecutable: string[] = []

  for (const [scriptPath, source] of pathSource) {
    const label = `${scriptPath} (${source})`
    if (!(await Bun.file(scriptPath).exists())) {
      missing.push(label)
      continue
    }
    try {
      const s = await stat(scriptPath)
      if ((s.mode & 0o100) === 0) notExecutable.push(label)
    } catch {
      missing.push(label)
    }
  }

  if (missing.length === 0 && notExecutable.length === 0) {
    return describeHealthyScripts(
      pathSource.size,
      countDispatchCommands(options.commands),
      options.swizPath
    )
  }

  const details: string[] = []
  if (missing.length > 0) {
    details.push(`${missing.length} missing: ${missing.join(", ")}`)
  }
  if (notExecutable.length > 0) {
    details.push(`${notExecutable.length} not executable: ${notExecutable.join(", ")}`)
  }
  return {
    name: NAME,
    status: "fail",
    detail: details.join("; "),
  }
}

export const configScriptsCheck: DiagnosticCheck = {
  name: "config-scripts",
  run: async () => [
    await checkInstalledConfigScripts({
      commands: await collectInstalledHookCommands(),
      swizPath: await whichExists("swiz"),
    }),
  ],
}
