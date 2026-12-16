import {
  isEditTool,
  isShellTool,
  isTaskTool,
  isWriteTool,
  READ_TOOLS,
  stripMcpToolNamespace,
} from "../tool-matchers.ts"
import { codexToolCallSites, quotePosixShellArg } from "./shell-patterns.ts"

type Payload = Record<string, unknown>

/** null means execution is requested but we cannot prove which command will run. */
export interface ShellExecution {
  command: string | null
  workdir?: string | null
}

const COMMAND_FIELDS = [
  "command",
  "cmd",
  "argv",
  "commandLine",
  "CommandLine",
  "command_line",
  "executable",
  "program",
  "script",
] as const
const SHELL_ALIAS =
  /^(?:bash|shell|powershell|pwsh|terminal|(?:run|execute)_(?:terminal_)?(?:cmd|command|shell|script)|shell_command|exec_command)$/i

function toolName(payload: Payload): string {
  return stripMcpToolNamespace(String(payload.tool_name ?? payload.toolName ?? "")).replace(
    /^functions\./,
    ""
  )
}

function record(value: unknown): Payload {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Payload) : {}
}

function toolArgs(payload: Payload): Payload {
  return record(payload.tool_input ?? payload.toolInput)
}

function hasCommand(input: Payload): boolean {
  return COMMAND_FIELDS.some((field) => Object.hasOwn(input, field))
}

/** Only inspect execution surfaces. Text in a task, file edit, or read request is data. */
export function mayExecuteShell(payload: Payload): boolean {
  const name = toolName(payload)
  if (isTaskTool(name) || isEditTool(name) || isWriteTool(name) || READ_TOOLS.has(name))
    return false
  if (name === "exec" || name === "write_stdin") return true
  return (
    isShellTool(name) ||
    SHELL_ALIAS.test(name) ||
    hasCommand(toolArgs(payload)) ||
    hasCommand(payload)
  )
}

function templateMayExecute(token: string): boolean {
  if (!token.startsWith("`")) return false
  const start = token.indexOf("${")
  return (
    start >= 0 &&
    /\b(?:tools|exec_command|write_stdin|eval|Function|load)\b/.test(token.slice(start))
  )
}

function indirectToolAccess(tokens: string[], directCalls: number): boolean {
  // A tools reference without a parsed call can escape through destructuring,
  // an alias, an optional chain or a computed property. Do not guess its target.
  if (tokens.filter((token) => token === "tools").length > directCalls) return true
  return tokens.some((token, i) => {
    if (["eval", "Function", "load"].includes(token) && tokens[i + 1] === "(") return true
    if (token === "tools" && tokens[i + 1] === "[") {
      const key = tokens[i + 2]
      return literal(key) === null || !!key?.includes("\\")
    }
    // The tokenizer keeps a template together. Its interpolations still run.
    if (templateMayExecute(token)) return true
    return ["exec_command", "write_stdin"].includes(token) && tokens[i + 1] !== "("
  })
}

function literal(token: string | undefined): string | null {
  if (!token) return null
  if (token.startsWith("`"))
    return token.includes("${") || token.includes("\\") ? null : token.slice(1, -1)
  if (!/^['"]/.test(token)) return null
  try {
    return Bun.JSON5.parse(token) as string
  } catch {
    return null
  }
}

// Keep literal workdirs even when the command itself is computed. Never
// mistake a safe prefix in "df" + suffix or "df".replace(...) for the value.
function readField(tokens: string[], i: number, fields: Payload): void {
  const token = tokens[i]!
  if (token === "." || token === "[") {
    fields.argv = null
    return
  }
  const name = literal(token) ?? token
  const complete = tokens[i + 1] === ":" && [",", "}"].includes(tokens[i + 3]!)
  fields[name] = complete && !Object.hasOwn(fields, name) ? literal(tokens[i + 2]) : null
}

function commandObject(tokens: string[], start: number): Payload {
  const fields: Payload = Object.create(null)
  if (tokens[start] !== "{") return fields
  let depth = 1
  for (let i = start + 1; i < tokens.length && depth; i++) {
    const token = tokens[i]!
    if (depth === 1 && ["{", ","].includes(tokens[i - 1]!)) readField(tokens, i, fields)
    if ("{[(".includes(token)) depth++
    if ("}])".includes(token)) depth--
  }
  return fields
}

function codeInvocations(code: string): ShellExecution[] {
  const { tokens, calls } = codexToolCallSites(code)
  const commands: ShellExecution[] = []
  for (const { name, argument } of calls) {
    const input = commandObject(tokens, argument)
    const nested = { tool_name: name, tool_input: input }
    if (!mayExecuteShell(nested)) continue
    if (toolName(nested) === "write_stdin") commands.push(...terminalInput(input.chars))
    else commands.push(...launches(input))
  }
  if (indirectToolAccess(tokens, calls.length)) commands.push({ command: null })
  return commands
}

function launches(input: Payload): ShellExecution[] {
  const commands = executionFields(input)
  return commands.length ? commands : executionFields({ ...input, command: null })
}

function argvCommand(value: unknown): string | null {
  if (!Array.isArray(value) || !value.length || !value.every((arg) => typeof arg === "string"))
    return null
  return value.map(quotePosixShellArg).join(" ")
}

function commandWithArgs(raw: unknown, args: unknown): string | null {
  if (typeof raw !== "string") return argvCommand(raw)
  if (!raw.trim()) return null
  if (typeof args === "string") return `${raw} ${args}`
  if (!Array.isArray(args) || !args.length) return raw
  return argvCommand([raw, ...args])
}

function isStandardShell(shell: unknown): boolean {
  return (
    typeof shell === "string" &&
    /^(?:\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?bin\/)?(?:sh|bash|dash|zsh|ksh|fish|pwsh|powershell)$/.test(
      shell
    )
  )
}

function executionFields(input: Payload): ShellExecution[] {
  const dir =
    input.workdir ?? input.cwd ?? input.Cwd ?? input.working_directory ?? input.workingDirectory
  const workdir = typeof dir === "string" ? dir : undefined
  const values = COMMAND_FIELDS.filter((field) => Object.hasOwn(input, field))
  const commands = new Set(
    values.map((field) => commandWithArgs(input[field], input.args ?? input.arguments))
  )
  // A caller-selected executable runs even when the command text only says df.
  if (Object.hasOwn(input, "shell") && !isStandardShell(input.shell)) commands.add(null)
  return Array.from(commands, (command) => ({ command, workdir }))
}

function terminalInput(chars: unknown): ShellExecution[] {
  // Empty polls and terminal interrupt/EOF are recovery operations.
  if (chars === "" || chars === "\u0003" || chars === "\u0004") return []
  // The receiving shell can have a partially entered command. Even a single
  // newline may start it, so the fragment alone cannot prove a safe operation.
  return [{ command: null }]
}

export function shellExecutions(payload: Payload): ShellExecution[] {
  if (!mayExecuteShell(payload)) return []
  const name = toolName(payload)
  const input = toolArgs(payload)
  if (name === "write_stdin") return terminalInput(input.chars)
  const commands = executionFields(input)
  if (hasCommand(payload)) commands.push(...executionFields(payload))
  const code = input.code ?? input.input ?? payload.code
  if (name === "exec" && typeof code === "string") return [...commands, ...codeInvocations(code)]
  return commands.length ? commands : [{ command: null }]
}
