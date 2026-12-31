#!/usr/bin/env bun

/**
 * PreToolUse hook: keep work out of Claude Code's temp folder, `/private/tmp/claude-<uid>`.
 *
 * Agents copied whole projects there and edited the copies. Commands that name the folder may only
 * read it, delete from it or move files out. Anything else may write or run there, so it is denied.
 */

import { basename, resolve } from "node:path"
import { resolveShellCwd } from "../src/cwd.ts"
import {
  preToolUseAllow,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizToolHook,
} from "../src/SwizHook.ts"
import { fileEditHookInputSchema, shellHookInputSchema } from "../src/schemas.ts"
import { isClaudeTempPath, mentionsClaudeTemp } from "../src/temp-paths.ts"
import {
  extractFileEditTargetPaths,
  isCodeChangeTool,
  isShellTool,
  shellCommandFromInput,
} from "../src/tool-matchers.ts"
import { type ShellInvocation, shellInvocations } from "../src/utils/dependency-commands.ts"
import { isDiskRecoveryCommand } from "../src/utils/disk-recovery.ts"
import { splitHeredocBodies } from "../src/utils/shell-heredocs.ts"
import { isReadOnlyInspectionCommand, quotePosixShellArg } from "../src/utils/shell-patterns.ts"
import { detectWriteOps } from "./pretooluse-inline-script-write-gate.ts"
import { collectVariables, expandWord } from "./pretooluse-scripted-source-edits.ts"

/** Commands that read, delete or stop processes, and shell syntax that does nothing by itself. */
const HARMLESS = new Set(
  [
    "awk basename cmp column comm diff dirname hexdump jq md5 md5sum sha256sum shasum strings xxd",
    "chflags chmod kill pgrep pkill swiz",
    ": [[ } break case cd continue declare done esac exit export fi for in local popd pushd read",
    "readonly return set shift unset wait",
  ].flatMap((names) => names.split(" "))
)
/** The last argument is the destination, so moving files out of the folder stays possible. */
const MOVERS = new Set(["cp", "ditto", "mv", "rsync"])
const FINDERS = new Set(["fd", "find"])
const FINDER_EXEC_RE = /^(?:-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/
const TIMEOUTS = new Set(["gtimeout", "timeout"])
const GH_WRITES = new Set(["clone", "download"])
const WORKTREE_CLEANUP = new Set(["list", "prune", "remove"])

const INTERPRETERS = new Set(
  "bun deno lua node osascript perl php pwsh python python3 ruby tsx".split(" ")
)
const INLINE_CODE_FLAG_RE = /^(?:-[cep]|-[np]e|--eval|--print|eval)$/
/** Changes that `detectWriteOps` does not list. Deleting is left out, because cleanup is allowed. */
const OTHER_CHANGES_RE =
  /\bmkdir|\bmkdtemp|\bcopyFile|\bcp(?:Sync)?\(|\bcopytree|\bshutil\.(?:copy|move)|\brename(?:Sync)?\(|\bsymlink|\bspawn|\bchild_process|\bexec(?:File)?Sync|\bsubprocess|\bos\.system|\bpopen|\bdo shell script|\$`/
const IMPORTS_TEMP_RE = /\b(?:from|import|require)\b[\s(]*['"`](?:\/private)?\/tmp\/claude-/

const denial = (path: string) =>
  [
    `Do not write or run anything in Claude's temp folder: ${path}`,
    "",
    "Edit the original files in the project, and run them there. Do not copy the project to another folder. This also applies to the scratchpad folder that your instructions name, and to small scripts and logs.",
    "",
    "  • Work without a scratch file where you can: read a command's output directly, and put a check in the project's tests.",
    "  • If a command needs a file, such as an issue body, use /tmp/<project>-<name> and `trash` it afterwards.",
    "  • To keep a file that is already in the temp folder, move it into the project with `mv`.",
    "",
    "You can still read the folder (Read, `ls`, `cat`, `rg`, `jq`) and clean it up (`trash <path>`, `swiz doctor disk --fix`).",
  ].join("\n")

/** The temp folder path that a word names, alone or attached as in `--cwd=/path` or `-C/path`. */
function tempPath(word: string, folder: string): string | null {
  const attached = /^(?:-[A-Za-z]|[^/]*[=:,])(\/.*)$/s.exec(word)?.[1]
  for (const candidate of [word, attached]) {
    const path = candidate && resolve(folder, candidate)
    if (path && isClaudeTempPath(path)) return path
  }
  return null
}

function changesFiles(code: string): boolean {
  return (
    detectWriteOps(code).length > 0 || OTHER_CHANGES_RE.test(code) || IMPORTS_TEMP_RE.test(code)
  )
}

function inlineCode(args: string[]): string | null {
  const flag = args.findIndex((arg) => INLINE_CODE_FLAG_RE.test(arg))
  return flag < 0 ? null : (args[flag + 1] ?? null)
}

/** `find … -exec` and `fd -x` run another command, so that command must be harmless too. */
function finderAllowed(args: string[], folder: string): boolean {
  if (args.some((arg) => /^-f(?:print|ls)/.test(arg))) return false
  return args.every((arg, index) => {
    if (!FINDER_EXEC_RE.test(arg)) return true
    const command = args.slice(index + 1)
    const end = command.findIndex((word) => word === ";" || word === "+")
    return isAllowed(end < 0 ? command : command.slice(0, end), folder)
  })
}

function timeoutAllowed(args: string[], folder: string): boolean {
  const duration = args.findIndex((arg) => /^[\d.]+[smhd]?$/.test(arg))
  return duration >= 0 && isAllowed(args.slice(duration + 1), folder)
}

function interpreterAllowed(args: string[]): boolean {
  const code = inlineCode(args)
  const editsInPlace = args.some((arg) => /^-\w*i/.test(arg))
  return code !== null && !editsInPlace && !changesFiles(code)
}

type Check = (args: string[], folder: string) => boolean

const forEach = (names: Iterable<string>, check: Check) =>
  [...names].map((name): [string, Check] => [name, check])

const CHECKS = new Map<string, Check>([
  ...forEach(HARMLESS, () => true),
  ...forEach(MOVERS, (args, folder) => !tempPath(args.at(-1) ?? ".", folder)),
  ...forEach(FINDERS, finderAllowed),
  ...forEach(TIMEOUTS, timeoutAllowed),
  ...forEach(INTERPRETERS, interpreterAllowed),
  ["gh", (args) => !args.some((arg) => GH_WRITES.has(arg))],
  ["sort", (args) => !args.some((arg) => /^(?:-o|--output)/.test(arg))],
])

/** Whether a command that names the folder only reads it, cleans it up or moves files out. */
function isAllowed(args: string[], folder: string): boolean {
  const [program = "", ...rest] = args
  if (program.includes("/") && tempPath(program, folder)) return false
  const name = basename(program)
  const check = CHECKS.get(name)
  if (check) return check(rest, folder)
  if (name === "git" && rest.includes("worktree")) {
    return WORKTREE_CLEANUP.has(rest[rest.indexOf("worktree") + 1] ?? "")
  }
  const command = args.map(quotePosixShellArg).join(" ")
  return isDiskRecoveryCommand(command) || isReadOnlyInspectionCommand(command)
}

function findOutput({ outputs = [] }: ShellInvocation, folder: string): string | null {
  for (const output of outputs) {
    const path = tempPath(output, folder)
    if (path) return path
  }
  return null
}

function findDenied(invocation: ShellInvocation, folder: string): string | null {
  const { args } = invocation
  const output = findOutput(invocation, folder)
  if (output || args.length === 0) return output

  // A setting such as `PATH=/path:$PATH` or `HOME=/path` also points the command at the folder.
  const settings = [...invocation.env.values()].filter(mentionsClaudeTemp)
  const words = args.map((word) => tempPath(word, folder)).filter((path) => path !== null)
  const [touched] = [...(isClaudeTempPath(folder) ? [folder] : []), ...words, ...settings]
  if (touched) return isAllowed(args, folder) ? null : touched

  const code = INTERPRETERS.has(basename(args[0]!)) ? inlineCode(args) : null
  return code && mentionsClaudeTemp(code) && changesFiles(code) ? "inline script" : null
}

/** Scripts sent to an interpreter on standard input. Shell heredocs are parsed as commands. */
function findDeniedHeredoc(command: string): string | null {
  const denied = splitHeredocBodies(command).heredocs.some(
    ({ body, header }) =>
      mentionsClaudeTemp(body) &&
      changesFiles(body) &&
      shellInvocations(header).some(({ args }) => INTERPRETERS.has(basename(args[0] ?? "")))
  )
  return denied ? "inline script" : null
}

/** Expand variables whose values use other variables, as in `A=/tmp; B=$A/x`. */
function expandFully(word: string, variables: Map<string, string>): string {
  let current = word
  for (let pass = 0; pass < 4; pass++) {
    const next = expandWord(current, variables)
    if (next === current) break
    current = next
  }
  return current
}

/** `for name in …` gives the variable a value. One that names the folder matters most. */
function setLoopVariable(args: string[], folder: string, variables: Map<string, string>): void {
  const [keyword, name, , ...items] = args
  if (keyword !== "for" || !name) return
  const item = items.find((word) => tempPath(word, folder))
  if (item) variables.set(name, item)
}

function findDeniedInvocation(command: string, cwd: string): string | null {
  const variables = collectVariables(command)
  const expand = (word: string) => expandFully(word, variables)
  let folder = cwd
  for (const invocation of shellInvocations(command)) {
    const args = invocation.args.map(expand)
    const outputs = invocation.outputs?.map(expand)
    const base = resolve(folder, expand(invocation.directory ?? "."))
    const denied = findDenied({ ...invocation, args, outputs }, base)
    if (denied) return denied
    if (/^(?:cd|pushd)$/.test(args[0] ?? "")) folder = resolve(folder, args[1] ?? ".")
    setLoopVariable(args, folder, variables)
  }
  return null
}

export function findDeniedCommand(command: string, cwd: string): string | null {
  if (!isClaudeTempPath(cwd) && !/claude-/i.test(command)) return null
  return findDeniedInvocation(command, cwd) ?? findDeniedHeredoc(command)
}

function findDeniedEdit(input: unknown): string | null {
  const { cwd, tool_input: tool = {} } = fileEditHookInputSchema.parse(input)
  // Deleting a file with a patch is cleanup.
  const keep = (patch: unknown) =>
    typeof patch === "string" ? patch.replace(/^\*\*\* Delete File: .*$/gm, "") : patch
  const { command, input: text, patch } = tool as Record<string, unknown>
  const targets = extractFileEditTargetPaths({
    ...tool,
    command: keep(command),
    input: keep(text),
    patch: keep(patch),
  })
  const { cwd: folder } = resolveShellCwd({ cwd })
  return targets.map((target) => resolve(folder, target)).find(isClaudeTempPath) ?? null
}

function evaluate(input: Parameters<SwizToolHook["run"]>[0]): SwizHookOutput {
  const toolName = input.tool_name ?? ""
  let denied: string | null = null
  if (isShellTool(toolName)) {
    const parsed = shellHookInputSchema.parse(input)
    const command = shellCommandFromInput(parsed.tool_input).normalize("NFKC")
    denied = findDeniedCommand(command, resolveShellCwd(parsed).cwd)
  } else if (isCodeChangeTool(toolName)) {
    denied = findDeniedEdit(input)
  }
  return denied ? preToolUseDeny(denial(denied)) : preToolUseAllow("")
}

const pretooluseClaudeTempFolder: SwizToolHook = {
  name: "pretooluse-claude-temp-folder",
  event: "preToolUse",
  matcher: "Edit|Write|NotebookEdit|Bash",
  timeout: 5,

  run: evaluate,
}

export default pretooluseClaudeTempFolder

if (import.meta.main) await runSwizHookAsMain(pretooluseClaudeTempFolder)
