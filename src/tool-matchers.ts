// ─── Cross-agent tool name matchers ──────────────────────────────────────────
//
// Maps tool names across agents (Claude Code, Cursor, Codex, Gemini) to
// canonical categories. Extracted from hooks/hook-utils.ts (issue #85
// decoupling) so src/ modules can import without reaching into hooks/.
//
// Agent tool-name equivalences:
//   Claude Code  | Cursor       | Codex              | Gemini
//   Bash         | Shell        | run_shell_command  | run_shell_command
//   Edit         | StrReplace   | apply_patch / functions.apply_patch | replace
//   Write        | Write        | apply_patch / functions.apply_patch | write_file
//   Read         | Read         | read_file          | read_file
//   Grep         | Grep         | grep_search        | grep_search
//   Glob         | Glob         | glob               | glob
//   NotebookEdit | EditNotebook | apply_patch / functions.apply_patch | —
//   Task/planning| TodoWrite    | —                  | write_todos

import { extractCodexExecCommands, extractShellReadTargetPaths } from "./utils/shell-patterns.ts"

export const SHELL_TOOLS = new Set([
  "Bash",
  "Shell",
  "run_shell_command",
  "shell",
  "shell_command",
  "exec_command",
  "functions.exec_command",
])
export const EDIT_TOOLS = new Set([
  "Edit",
  "MultiEdit",
  "StrReplace",
  "replace",
  "apply_patch",
  "functions.apply_patch",
  "replace_file_content",
  "edit_file",
  "multi_replace_file_content",
])
export const WRITE_TOOLS = new Set([
  "Write",
  "write_file",
  "write_to_file",
  "apply_patch",
  "functions.apply_patch",
])
export const READ_TOOLS = new Set(["Read", "read_file", "read_many_files", "view_file"])
export const NOTEBOOK_TOOLS = new Set([
  "NotebookEdit",
  "EditNotebook",
  "apply_patch",
  "functions.apply_patch",
])
export const TASK_TOOLS = new Set([
  "Task",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
  "TodoWrite",
  "write_todos",
])
export const TASK_CREATE_TOOLS = new Set(["TaskCreate", "TodoWrite", "write_todos"])
export const TASK_UPDATE_TOOLS = new Set(["TaskUpdate"])
export const TASK_LIST_TOOLS = new Set(["TaskList"])
export const TASK_GET_TOOLS = new Set(["TaskGet"])
export const SEARCH_TOOLS = new Set([
  "Grep",
  "Glob",
  "grep_search",
  "glob",
  "grep_files",
  "list_dir",
])
export const SKILL_TOOLS = new Set(["Skill"])

/** Browser MCP families prohibited in favour of the computer-use browser tools. */
export const BANNED_BROWSER_TOOL_MATCHER =
  "mcp__chrome_devtools__.*|mcp__chrome-devtools__.*|mcp__playwright__.*|mcp__puppeteer__.*"

export function isBannedBrowserTool(name: string): boolean {
  return /^(?:mcp__chrome[_-]devtools__|mcp__playwright__|mcp__puppeteer__).+$/.test(name)
}

export function isShellTool(name: string): boolean {
  return SHELL_TOOLS.has(name)
}
export function isEditTool(name: string): boolean {
  return EDIT_TOOLS.has(name)
}
export function isWriteTool(name: string): boolean {
  return WRITE_TOOLS.has(name)
}
export function isNotebookTool(name: string): boolean {
  return NOTEBOOK_TOOLS.has(name)
}
export function isTaskTool(name: string): boolean {
  return TASK_TOOLS.has(name)
}
export function isTaskCreateTool(name: string): boolean {
  return TASK_CREATE_TOOLS.has(name)
}
export function isTaskUpdateTool(name: string): boolean {
  return TASK_UPDATE_TOOLS.has(name)
}
export function isTaskListTool(name: string): boolean {
  return TASK_LIST_TOOLS.has(name)
}

/** `mcp__<server>__<tool>` → `<tool>`; returns the name unchanged when not MCP-namespaced. */
export function stripMcpToolNamespace(name: string): string {
  const match = /^mcp__[^_]+(?:_[^_]+)*__(.+)$/.exec(name)
  return match?.[1] ?? name
}

/**
 * True for a task-listing call from any provider, including MCP equivalents such as
 * `mcp__swiz__TaskList`.
 *
 * Use this to answer "did the agent recently review its task list?" — an MCP listing is real
 * evidence of that. Do NOT use it to decide whether the *native* task tools exist: MCP task tools
 * write to a different store, so treating them as native leaves governance enforcing against a
 * queue that can never fill. See `isNativeTaskToolName` in utils/inline-hook-helpers.ts.
 */
export function isAnyProviderTaskListTool(name: string): boolean {
  return isTaskListTool(stripMcpToolNamespace(name))
}
/**
 * True for a task-creation call from any provider, including `mcp__swiz__TaskCreate`.
 *
 * Same split as {@link isAnyProviderTaskListTool}: use this for behavioural questions — "did the
 * agent just create a task?" — where an MCP creation is real evidence. Do NOT use it to decide
 * whether the *native* tools exist, or to route a call into native input validation.
 */
export function isAnyProviderTaskCreateTool(name: string): boolean {
  return isTaskCreateTool(stripMcpToolNamespace(name))
}

/**
 * True for a task-update call from any provider, including `mcp__swiz__TaskUpdate`.
 *
 * See {@link isAnyProviderTaskCreateTool} for when this is the right matcher.
 */
export function isAnyProviderTaskUpdateTool(name: string): boolean {
  return isTaskUpdateTool(stripMcpToolNamespace(name))
}

export function isTaskGetTool(name: string): boolean {
  return TASK_GET_TOOLS.has(name)
}
export function isSkillTool(name: string): boolean {
  return SKILL_TOOLS.has(name)
}
export function isFileEditTool(name: string): boolean {
  return EDIT_TOOLS.has(name) || WRITE_TOOLS.has(name)
}
export function isCodeChangeTool(name: string): boolean {
  return EDIT_TOOLS.has(name) || WRITE_TOOLS.has(name) || NOTEBOOK_TOOLS.has(name)
}

const APPLY_PATCH_FILE_PREFIXES = [
  "*** Update File: ",
  "*** Delete File: ",
  "*** Add File: ",
  "*** Move to: ",
]

export type ToolMatcherValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | ToolMatcherValue[]
  | { [key: string]: ToolMatcherValue }

export type ToolMatcherRecord = { [key: string]: ToolMatcherValue }

function isRecord(value: ToolMatcherValue | object): value is ToolMatcherRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function addPath(paths: Set<string>, value: ToolMatcherValue | undefined): void {
  if (typeof value !== "string") return
  const trimmed = value.trim()
  if (trimmed) paths.add(trimmed)
}

function basenameForPath(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, "/").replace(/\/+$/, "")
  return normalized.split("/").pop() ?? ""
}

export function isSkillMdPath(filePath: string): boolean {
  return basenameForPath(filePath) === "SKILL.md"
}

export function isMarkdownPath(filePath: string): boolean {
  return basenameForPath(filePath).toLowerCase().endsWith(".md")
}

export function extractApplyPatchFilePaths(command: string): string[] {
  const paths = new Set<string>()
  for (const line of command.split("\n")) {
    const prefix = APPLY_PATCH_FILE_PREFIXES.find((candidate) => line.startsWith(candidate))
    if (!prefix) continue
    addPath(paths, line.slice(prefix.length))
  }
  return [...paths]
}

function addPatchPaths(paths: Set<string>, patch: ToolMatcherValue | undefined): void {
  if (typeof patch !== "string") return
  for (const line of patch.split("\n")) {
    const match = line.match(/^\+\+\+\s+b\/(.+)$/)
    if (match?.[1]) addPath(paths, match[1])
  }
}

function addNestedPathRecords(paths: Set<string>, items: ToolMatcherValue | undefined): void {
  if (!Array.isArray(items)) return
  for (const item of items) {
    if (typeof item === "string") {
      addPath(paths, item)
    } else if (isRecord(item)) {
      addPath(paths, item.file_path)
      addPath(paths, item.filePath)
      addPath(paths, item.path)
    }
  }
}

const COMMON_PATH_KEYS = [
  "file_path",
  "filePath",
  "target_file",
  "TargetFile",
  "path",
  "Path",
  "file",
  "AbsolutePath",
  "notebook_path",
  "notebookPath",
] as const

const COMMON_NESTED_PATH_KEYS = ["files", "paths", "file_paths", "filePaths"] as const

export function extractFileEditTargetPaths(toolInput: ToolMatcherValue | object): string[] {
  if (typeof toolInput === "string") return extractApplyPatchFilePaths(toolInput)
  if (!isRecord(toolInput)) return []

  const paths = new Set<string>()
  for (const key of COMMON_PATH_KEYS) {
    addPath(paths, toolInput[key])
  }

  addNestedPathRecords(paths, toolInput.edits)
  addNestedPathRecords(paths, toolInput.changes)
  for (const key of COMMON_NESTED_PATH_KEYS) {
    addNestedPathRecords(paths, toolInput[key])
  }

  for (const key of ["command", "input", "patch"]) {
    const patch = toolInput[key]
    if (typeof patch === "string") {
      for (const filePath of extractApplyPatchFilePaths(patch)) paths.add(filePath)
    }
  }

  addPatchPaths(paths, toolInput.patch)
  return [...paths]
}

export function extractFileReadTargetPaths(toolInput: ToolMatcherValue | object): string[] {
  if (!isRecord(toolInput)) return []

  const paths = new Set<string>()
  for (const key of COMMON_PATH_KEYS) {
    addPath(paths, toolInput[key])
  }

  for (const key of COMMON_NESTED_PATH_KEYS) {
    addNestedPathRecords(paths, toolInput[key])
  }
  return [...paths]
}

/** Shell command text from a shell tool's input: a string, or the script of an argv array. */
export function shellCommandFromInput(toolInput: ToolMatcherValue | object | undefined): string {
  if (!isRecord(toolInput)) return ""
  const command = toolInput.command ?? toolInput.cmd
  if (typeof command === "string") return command
  if (Array.isArray(command)) {
    const last = command[command.length - 1]
    return typeof last === "string" ? last : ""
  }
  return ""
}

function codexExecReadTargets(toolInput: ToolMatcherValue | object | undefined): string[] {
  if (!isRecord(toolInput)) return []
  const code = toolInput.code ?? toolInput.input
  if (typeof code !== "string") return []
  return [...new Set(extractCodexExecCommands(code).flatMap(extractShellReadTargetPaths))]
}

/**
 * File paths a tool call reads, or [] when it reads none. Covers read tools (`Read`, `read_file`,
 * ...), shell file-viewing commands (`cat`, `sed -n`, `head`, ...) and the shell commands inside
 * Codex's `exec` wrapper.
 */
export function getFileReadTargets(
  toolName: string | undefined,
  toolInput: ToolMatcherValue | object | undefined
): string[] {
  if (!toolName) return []
  if (READ_TOOLS.has(toolName)) return extractFileReadTargetPaths(toolInput ?? {})
  if (isShellTool(toolName)) return extractShellReadTargetPaths(shellCommandFromInput(toolInput))
  if (toolName === "exec" || toolName === "functions.exec") return codexExecReadTargets(toolInput)
  return []
}

export function isSkillMdOnlyFileEditPayload(
  toolName: string | undefined,
  payload: ToolMatcherRecord
): boolean {
  if (!toolName || !isFileEditTool(toolName)) return false
  const toolInput = payload.tool_input ?? payload.toolInput
  const targets = extractFileEditTargetPaths(toolInput)
  return targets.length > 0 && targets.every(isSkillMdPath)
}

export function isMarkdownOnlyFileReadPayload(
  toolName: string | undefined,
  payload: ToolMatcherRecord
): boolean {
  // Read tools only: a shell `cat a.md && rm x` names a markdown read but runs more than a read.
  if (!toolName || !READ_TOOLS.has(toolName)) return false
  const targets = getFileReadTargets(toolName, payload.tool_input ?? payload.toolInput)
  return targets.length > 0 && targets.every(isMarkdownPath)
}
