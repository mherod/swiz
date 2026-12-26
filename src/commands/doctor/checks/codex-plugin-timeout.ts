import { lstat, readdir } from "node:fs/promises"
import { join } from "node:path"
import {
  applyEdits,
  type Edit,
  type Node as JsonNode,
  type ParseError,
  parseTree,
} from "jsonc-parser"
import { rcompare, valid } from "semver"
import { CODEX_SESSION_END_MAX_SEC } from "../../../dispatch/timeouts.ts"
import { canonicalizePath } from "../../../project-identity.ts"
import { backup } from "../../../utils/file-utils.ts"
import { codexHookHome } from "../../manage-hooks.ts"
import type { CheckResult, DiagnosticCheck } from "../types.ts"

const PLUGIN_ID = "codex@openai-codex"
const CHECK_NAME = "OpenAI Codex plugin timeout"

async function pluginEnabled(home: string): Promise<boolean> {
  const file = Bun.file(join(home, "config.toml"))
  if (!(await file.exists())) return false
  const config = Bun.TOML.parse(await file.text()) as {
    features?: { hooks?: boolean; plugins?: boolean }
    plugins?: Record<string, { enabled?: boolean }>
  }
  const plugin = config.plugins?.[PLUGIN_ID]
  if (!plugin || plugin.enabled === false) return false
  return config.features?.hooks !== false && config.features?.plugins !== false
}

async function pluginHooksPath(): Promise<string | null> {
  const home = codexHookHome()
  if (!home || !(await pluginEnabled(home))) return null
  const root = join(home, "plugins/cache/openai-codex/codex")
  const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return []
    throw error
  })
  // Codex prefers a local installation, then the highest version. Never
  // fall back to patching stale releases when the active one has no hooks.
  const versions = entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
  const version = versions.includes("local")
    ? "local"
    : versions.filter((v) => valid(v)).sort(rcompare)[0]
  if (!version) return null
  const path = join(root, version, "hooks/hooks.json")
  if (!(await Bun.file(path).exists())) return null
  if (canonicalizePath(path) !== path) throw new Error(`Refusing linked plugin path ${path}`)
  return path
}

function property(node: JsonNode | undefined, key: string): JsonNode | undefined {
  if (node?.type !== "object") throw new Error("Expected a hook object")
  const matches = node.children?.filter((child) => child.children?.[0]?.value === key) ?? []
  if (matches.length > 1) throw new Error(`Duplicate ${key} field`)
  return matches[0]?.children?.[1]
}

function items(node: JsonNode | undefined): JsonNode[] {
  if (node?.type !== "array") throw new Error("Expected a hook list")
  return node.children ?? []
}

function isCommand(handler: JsonNode): boolean {
  const type = property(handler, "type")
  if (type?.type !== "string") throw new Error("Missing handler type")
  if (type.value !== "command") return false
  if (property(handler, "command")?.type !== "string") throw new Error("Missing hook command")
  return true
}

function timeoutEdit(handler: JsonNode): Edit[] {
  if (!isCommand(handler)) return []
  const timeout = property(handler, "timeout")
  if (!timeout || timeout.type === "null") return []
  if (!Number.isSafeInteger(timeout.value) || timeout.value < 0) throw new Error("Invalid timeout")
  if (timeout.value <= CODEX_SESSION_END_MAX_SEC) return []
  return [
    { offset: timeout.offset, length: timeout.length, content: String(CODEX_SESSION_END_MAX_SEC) },
  ]
}

/** Change numeric tokens only. Keep every command, unknown field and whitespace byte intact. */
function timeoutEdits(text: string): Edit[] {
  const errors: ParseError[] = []
  const root = parseTree(text, errors, { disallowComments: true })
  if (errors.length) throw new Error("Invalid JSON")
  const groups = property(property(root, "hooks"), "SessionEnd")
  if (!groups) return []
  return items(groups).flatMap((group) => items(property(group, "hooks")).flatMap(timeoutEdit))
}

async function inspectPluginTimeout() {
  const path = await pluginHooksPath()
  if (!path) return null
  const text = await Bun.file(path).text()
  try {
    return { path, text, edits: timeoutEdits(text) }
  } catch (error) {
    throw new Error(`Cannot safely edit ${path}. ${error instanceof Error ? error.message : error}`)
  }
}

export const codexPluginTimeoutCheck: DiagnosticCheck = {
  name: "codex-plugin-timeout",
  async run() {
    const name = CHECK_NAME
    try {
      const plan = await inspectPluginTimeout()
      if (!plan) return []
      if (!plan.edits.length)
        return { name, status: "pass", detail: "SessionEnd timeouts within limit" }
      return {
        name,
        status: "warn",
        detail: `Codex is clamping SessionEnd hook timeout to ${CODEX_SESSION_END_MAX_SEC}s in ${plan.path}. Run swiz doctor --codex-hooks --fix to back up and update the file. Codex will require review of all ${PLUGIN_ID} hooks in /hooks.`,
      }
    } catch (error) {
      return {
        name,
        status: "fail",
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  },
}

export function needsCodexPluginTimeoutRepair(results: CheckResult[]): boolean {
  return results.some((r) => r.name === CHECK_NAME && r.status === "warn")
}

async function checkWriteTarget(path: string): Promise<void> {
  const info = await lstat(path).catch((error) => {
    if (error.code === "ENOENT") return null
    throw error
  })
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error(`Unsafe plugin file ${path}`)
}

export async function repairCodexPluginTimeout(): Promise<string | null> {
  const plan = await inspectPluginTimeout()
  if (!plan?.edits.length) return null
  const { path, text, edits } = plan
  const updated = applyEdits(text, edits)
  await checkWriteTarget(path)
  await checkWriteTarget(`${path}.bak`)
  await backup(path)
  if ((await Bun.file(path).text()) !== text || (await Bun.file(`${path}.bak`).text()) !== text)
    throw new Error(`Plugin hooks changed during repair. Retry with the current ${path}.`)
  await Bun.write(path, updated)
  if ((await Bun.file(path).text()) !== updated) throw new Error(`Could not verify ${path}`)
  return path
}
