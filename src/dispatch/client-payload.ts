/**
 * Map agent-specific dispatch JSON onto canonical Swiz hook fields before backfills.
 *
 * **Cursor** (`hooks.json`) sends `conversation_id` instead of `session_id`, and
 * `workspace_roots: string[]` instead of a single `cwd`. Other fields (`generation_id`,
 * `model`, `status`, `loop_count`, `cursor_version`, `user_email`, `transcript_path`,
 * `hook_event_name`) are left on the payload for hooks that read them. Stop event names
 * use canonical casing internally. The original route still selects Cursor's output format.
 *
 * **Cursor shell hooks** (`beforeShellExecution` / `afterShellExecution`, mapped to
 * `preToolUse` / `postToolUse`) send a top-level **`command`** string without **`tool_name`**
 * or **`tool_input`**. Those are synthesized as Claude-style **`Bash`** + **`tool_input.command`**
 * so manifest matchers and hooks match.
 *
 * **cwd:** Cursor sometimes sends `cwd` as the global user-data directory (`…/.cursor`) while
 * also sending `workspace_roots`. We set `cwd` to the first workspace root when the payload
 * `cwd` is missing, empty, or not under any listed root. When `workspace_roots` is absent but
 * `cwd` is that global `…/.cursor` path (not `…/.cursor/projects/…`), we clear `cwd` so
 * `swiz dispatch` can inject `process.cwd()` from the launcher (the real project directory).
 */
import { isShellTool } from "../tool-matchers.ts"

/** Load the Antigravity schemas only for native tool calls or file operands. */
export async function normalizeClientPayload(payload: Record<string, any>): Promise<void> {
  const input = payload.tool_input
  if (
    payload.toolCall !== undefined ||
    input?.Path !== undefined ||
    input?.TargetFile !== undefined
  ) {
    const { normalizeAntigravityTool } = await import("./antigravity-payload.ts")
    normalizeAntigravityTool(payload)
  }
  normalizeCommonPayload(payload)
}

function normalizeSessionId(payload: Record<string, any>): void {
  const sid = payload.session_id
  if (typeof sid === "string" && sid.trim()) return
  const conv = payload.conversation_id
  if (typeof conv === "string" && conv.trim()) {
    payload.session_id = conv.trim()
  }
}

function parseWorkspaceRoots(rootsRaw: unknown): string[] {
  if (!Array.isArray(rootsRaw)) return []
  return rootsRaw
    .filter((r): r is string => typeof r === "string" && r.trim() !== "")
    .map((r) => r.trim().replace(/\/+$/, ""))
}

function normalizeCwd(payload: Record<string, any>): void {
  const roots = parseWorkspaceRoots(payload.workspace_roots)
  const cwdStr = typeof payload.cwd === "string" ? payload.cwd.trim().replace(/\/+$/, "") : ""

  if (roots.length > 0) {
    const underSomeRoot =
      cwdStr !== "" && roots.some((r) => cwdStr === r || cwdStr.startsWith(`${r}/`))
    if (cwdStr === "" || !underSomeRoot) {
      payload.cwd = roots[0]
    }
  } else if (cwdStr !== "" && isCursorGlobalUserDataCwd(cwdStr)) {
    Reflect.deleteProperty(payload, "cwd")
    // Flag that cwd was cleared so backfillPayloadDefaults() can warn if it falls back
    payload._cwdCleared = true
  }
}

export function normalizeCommonPayload(payload: Record<string, any>): void {
  for (const [canonical, native] of [
    ["session_id", "conversationId"],
    ["workspace_roots", "workspacePaths"],
    ["transcript_path", "transcriptPath"],
    ["model", "modelName"],
    ["prompt", "lastUserInput"],
    ["hook_event_name", "hookEventName"],
    ["stop_hook_active", "continuationActive"],
  ] as const) {
    if (payload[canonical] === undefined && payload[native] !== undefined)
      payload[canonical] = payload[native]
  }
  if (payload._agent === "cursor" || payload.conversation_id) {
    if (payload.hook_event_name === "stop") payload.hook_event_name = "Stop"
    if (payload.hook_event_name === "subagentStop") payload.hook_event_name = "SubagentStop"
  }
  normalizeSessionId(payload)
  normalizeCwd(payload)
  normalizeCursorShellCommandShape(payload)
  normalizeCursorToolOutcome(payload)
  normalizeShellCommandInput(payload)
}

function decodeToolOutput(value: unknown): unknown {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/** Cursor serializes tool results and gives tool failures a separate message field. */
function normalizeCursorToolOutcome(payload: Record<string, any>): void {
  if (payload.tool_response === undefined && payload.tool_output !== undefined)
    payload.tool_response = decodeToolOutput(payload.tool_output)
  if (payload.error === undefined && typeof payload.error_message === "string")
    payload.error = payload.error_message
}

/** Codex exec_command calls the command `cmd`; hooks consume `command`. */
function normalizeShellCommandInput(payload: Record<string, any>): void {
  if (!isShellTool(payload.tool_name ?? "")) return
  const input = payload.tool_input
  if (!input || typeof input !== "object" || Array.isArray(input)) return
  if (typeof input.cmd === "string") input.command = input.cmd
}

/** True for Cursor's top-level config dir (`…/.cursor`), not workspace metadata under `projects/`. */
function isCursorGlobalUserDataCwd(cwd: string): boolean {
  const t = cwd.replace(/\/+$/, "") || cwd
  return /\/\.cursor$/.test(t) && !t.includes("/.cursor/projects/")
}

function hasExistingToolName(payload: Record<string, any>): boolean {
  const name = payload.tool_name ?? payload.toolName
  return typeof name === "string" && name.trim().length > 0
}

function hasExistingToolInput(payload: Record<string, any>): boolean {
  const ti = payload.tool_input ?? payload.toolInput
  if (!ti || typeof ti !== "object" || Array.isArray(ti)) return false
  const t = ti as Record<string, any>
  if (typeof t.command === "string" && t.command.trim()) return true
  return Object.keys(t).length > 0
}

/**
 * Cursor IDE shell events use `{ command: "..." }` at the top level. Swiz hooks expect
 * `tool_name` + `tool_input.command` like Claude Code PreToolUse.
 */
function normalizeCursorShellCommandShape(payload: Record<string, any>): void {
  const cmd = payload.command
  if (typeof cmd !== "string" || !cmd.trim()) return
  if (hasExistingToolName(payload) || hasExistingToolInput(payload)) return

  const toolInput: Record<string, any> = { command: cmd.trim() }
  if (payload.sandbox === true) {
    toolInput.sandbox = true
  }
  payload.tool_name = "Bash"
  payload.tool_input = toolInput
}
