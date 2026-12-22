import {
  type HookGroup,
  hookIdentifier,
  type InlineHookDef,
  isInlineHookDef,
  manifest,
} from "../../../manifest.ts"
import type { CheckResult, DiagnosticCheck } from "../types.ts"

const NAME = "Manifest handler paths"

/** Describe why the dispatcher could not run an inline hook, if it could not. */
function findHandlerProblem(
  def: InlineHookDef,
  event: string,
  hooksById: Map<string, InlineHookDef["hook"]>
): string | undefined {
  // Types rule these cases out, but a broken import still yields them at runtime.
  const hook = def.hook as Partial<InlineHookDef["hook"]> | undefined
  if (!hook?.name?.trim()) return `unnamed hook on ${event}`
  if (typeof hook.run !== "function") return `${hook.name} on ${event} has no run function`

  // One hook may serve several events. Two different hooks may not share an id,
  // because hooks are disabled by it.
  const id = hookIdentifier(def)
  const existing = hooksById.get(id)
  if (existing && existing !== def.hook) return `${id} is used by two different hooks`
  hooksById.set(id, def.hook)
  return undefined
}

function summarizeHandlers(
  inlineCount: number,
  uniqueCount: number,
  fileCount: number
): CheckResult {
  if (inlineCount > 0) {
    return {
      name: NAME,
      status: "pass",
      detail: `all ${inlineCount} inline handlers callable (${uniqueCount} unique hooks)`,
    }
  }
  if (fileCount > 0) {
    return {
      name: NAME,
      status: "warn",
      detail: `no inline handlers to verify; ${fileCount} file-based hooks`,
    }
  }
  return { name: NAME, status: "fail", detail: "no handlers registered in the manifest" }
}

/** Verify that every inline manifest hook has a usable handler and identifier. */
export function checkManifestHandlers(groups: HookGroup[] = manifest): CheckResult {
  const hooksById = new Map<string, InlineHookDef["hook"]>()
  const problems: string[] = []
  let inlineCount = 0
  let fileCount = 0

  for (const group of groups) {
    for (const def of group.hooks) {
      if (!isInlineHookDef(def)) {
        fileCount++
        continue
      }
      inlineCount++
      const problem = findHandlerProblem(def, group.event, hooksById)
      if (problem) problems.push(problem)
    }
  }

  if (problems.length > 0) {
    const detail = `${problems.length} broken: ${problems.join(", ")}`
    return { name: NAME, status: "fail", detail }
  }
  return summarizeHandlers(inlineCount, hooksById.size, fileCount)
}

export const manifestPathsCheck: DiagnosticCheck = {
  name: "manifest-paths",
  run: async () => [checkManifestHandlers()],
}
