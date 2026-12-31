#!/usr/bin/env bun

/**
 * PreToolUse hook: steer agents away from scripts that edit project files.
 *
 * Saving a script whose Node, Bun or Deno write calls target JS/TS source gets a warning.
 * Running one or regenerating the same output with a patch is denied.
 * A script that is not committed, Python included, also may not change any other file that is
 * already in the project.
 * Inline `-e` scripts belong to pretooluse-inline-script-write-gate.
 */

import { basename, resolve } from "node:path"
import { resolveShellCwd } from "../src/cwd.ts"
import { getHomeDirOrNull } from "../src/home.ts"
import {
  preToolUseAllow,
  preToolUseAllowWithContext,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizToolHook,
} from "../src/SwizHook.ts"
import { fileEditHookInputSchema, shellHookInputSchema } from "../src/schemas.ts"
import {
  extractFileEditTargetPaths,
  isFileEditTool,
  isShellTool,
  shellCommandFromInput,
} from "../src/tool-matchers.ts"
import { shellInvocations } from "../src/utils/dependency-commands.ts"
import { computeProjectedContent } from "../src/utils/edit-projection.ts"
import { findProjectFileEdits, listFiles } from "../src/utils/project-file-edits.ts"
import {
  denyLocked,
  protectedSourceEdit,
  SCRIPT_DENIAL,
} from "../src/utils/scripted-source-targets.ts"
import { splitHeredocBodies } from "../src/utils/shell-heredocs.ts"
import { findSourceWrites, type SourceWrite } from "../src/utils/source-write-detection.ts"
import { isSafeTempPath } from "./pretooluse-banned-commands.ts"

const SOURCE_FILE_RE = /\.[cm]?[jt]sx?$/
const SCRIPT_FILE_RE = /\.(?:[cm]?[jt]sx?|py)$/
const TEST_FILE_RE = /\.test\.|\.spec\.|__tests__|\/test\//
/** Build output and generated code come from scripts by design. */
const GENERATED_TARGET_RE =
  /(?:^|\/)(?:dist|build|out|coverage|generated|__generated__|\.next|node_modules)\/|\.(?:gen|generated|min|bundle)\.[cm]?[jt]sx?$/
const MAY_INVOLVE_SCRIPT_RE =
  /\b(?:bun|node|deno|tsx|ts-node|uv)\b|\bpython|\.(?:[cm]?[jt]sx?|py)\b/
const HEREDOC_FILE_RE =
  /(?:>>?|\btee\s+(?:-a\s+)?)\s*(["']?)([^\s"'|;&<>]+\.(?:[cm]?[jt]sx?|py))\1(?=\s|$)/

const RUNTIMES = new Set(["bun", "node", "deno", "tsx", "ts-node", "python"])
/** `python3.12` and `/usr/bin/python3` are both `python`. */
const runtimeName = (word: string) => basename(word).replace(/^python[\d.]+$/, "python")
/** Commands that start another command, such as `pnpm exec bun a.ts` or `timeout 60 bun a.ts`. */
const LAUNCHERS = new Set([
  "npx",
  "bunx",
  "pnpx",
  "npm",
  "pnpm",
  "yarn",
  "timeout",
  "gtimeout",
  "xargs",
  "caffeinate",
  "uv",
])
/** Runtime subcommands that check, bundle or install instead of running a script. */
const NON_RUNNING_SUBCOMMANDS = new Set([
  "add",
  "build",
  "bundle",
  "check",
  "fmt",
  "install",
  "lint",
  "test",
])
const RUNTIME_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--preload",
  "--config",
  "-c",
  "--env-file",
  "--input-type",
  "--conditions",
  "--tsconfig",
])

const MAX_LISTED_WRITES = 5

interface ScriptRun {
  /** Path as typed, or null when the script arrives on standard input. */
  script: string | null
  args: string[]
  /** Folder chosen with `bun --cwd` or `pnpm --dir`. */
  directory?: string
}

interface SavedScript {
  path: string
  body: string
}

interface ScriptSource {
  path: string
  body: string
  /** Folder the script runs in. */
  cwd: string
  args?: string[]
  /** Files written earlier in the same command, which are not on disk yet. */
  saved?: SavedScript[]
}

function runtimeIndex(argv: string[]): number {
  const [first = "", second] = argv
  const launched = LAUNCHERS.has(basename(first)) || (first === "bun" && second === "x")
  if (!launched) return 0
  // `uv run fix.py` needs no runtime name.
  if (first === "uv" && second === "run" && SCRIPT_FILE_RE.test(argv[2] ?? "")) return 2
  return argv.findIndex((word, index) => index > 0 && RUNTIMES.has(runtimeName(word)))
}

function launcherDirectory(options: string[]): string | undefined {
  const index = options.findIndex((option) => option === "--dir" || option === "-C")
  return index < 0 ? undefined : options[index + 1]
}

/** Skip a runtime's own flags, up to the script, the subcommand or `-`. */
function skipRuntimeFlags(argv: string[], start: number): { index: number; directory?: string } {
  let directory = launcherDirectory(argv.slice(0, start))
  let index = start + 1
  let sawRun = false
  for (; index < argv.length; index++) {
    const argument = argv[index]!
    if (argument === "--cwd") directory = argv[++index]
    else if (argument.startsWith("--cwd=")) directory = argument.slice("--cwd=".length)
    else if (RUNTIME_VALUE_FLAGS.has(argument)) index++
    else if (argument === "run" && !sawRun) sawRun = true
    else if (argument === "-" || !argument.startsWith("-")) break
  }
  return { index, directory }
}

/** Find what a command runs: `bun a.ts`, `deno run -A a.ts`, `npx tsx a.ts` or `./a.ts`. */
export function parseScriptRun(argv: string[]): ScriptRun | null {
  const start = runtimeIndex(argv)
  const executable = argv[start] ?? ""
  if (SCRIPT_FILE_RE.test(executable)) return { script: executable, args: argv.slice(start + 1) }
  if (!RUNTIMES.has(runtimeName(executable))) return null

  const { index, directory } = skipRuntimeFlags(argv, start)
  const script = argv[index] ?? "-"
  const args = argv.slice(index + 1)
  if (script === "-") return { script: null, args, directory }
  if (NON_RUNNING_SUBCOMMANDS.has(script) || !SCRIPT_FILE_RE.test(script)) return null
  return { script, args, directory }
}

/** Expand `~`, `$HOME`, `$TMPDIR`, `$(mktemp)` and variables assigned in the same command. */
export function expandWord(word: string, variables: Map<string, string>): string {
  const home = getHomeDirOrNull() ?? "~"
  return word
    .replace(/^~(?=\/)/, () => home)
    .replace(/\$(?:\{(\w+)\}|(\w+))/g, (reference, braced?: string, bare?: string) => {
      return variables.get(braced ?? bare ?? "") ?? reference
    })
    .replace(/^(?:\$\(mktemp\b[^)]*\)|`mktemp\b[^`]*`)/, "/tmp/mktemp")
}

export function collectVariables(command: string): Map<string, string> {
  const variables = new Map([
    ["HOME", getHomeDirOrNull() ?? "~"],
    ["TMPDIR", "/tmp"],
  ])
  for (const { args, env } of shellInvocations(command)) {
    if (args.length === 0) for (const [name, value] of env) variables.set(name, value)
    if (args[0] !== "export") continue
    for (const assignment of args.slice(1)) {
      const separator = assignment.indexOf("=")
      if (separator > 0) {
        variables.set(assignment.slice(0, separator), assignment.slice(separator + 1))
      }
    }
  }
  return variables
}

/** A name for the script that a command reads from standard input, or null when it reads none. */
function stdinScriptName(header: string): string | null {
  for (const { args } of shellInvocations(header)) {
    if (parseScriptRun(args)?.script !== null) continue
    if (!args.some((word) => runtimeName(word) === "python")) return "stdin.ts"
    // With `-c` the code is an argument, so standard input is only data.
    if (!args.includes("-c")) return "stdin.py"
  }
  return null
}

async function readScript(path: string): Promise<string> {
  try {
    return await Bun.file(path).text()
  } catch {
    return ""
  }
}

function moduleReader(saved: SavedScript[]) {
  return (module: string): Promise<string> => {
    const body = saved.findLast((file) => file.path === module)?.body
    return body === undefined ? readScript(module) : Promise.resolve(body)
  }
}

const isScriptOutput = (path: string) => isSafeTempPath(path) || GENERATED_TARGET_RE.test(path)

/** A path that starts with an unknown folder cannot be placed, so it counts as project source. */
function isProjectSource(target: string, cwd: string): boolean {
  const path = target.startsWith("…") ? target : resolve(cwd, target)
  return !isSafeTempPath(path) && !GENERATED_TARGET_RE.test(target)
}

/** The JS/TS files that a Node, Bun or Deno script writes. */
async function projectWrites(script: ScriptSource): Promise<SourceWrite[]> {
  const { path, cwd, args = [], saved = [] } = script
  if (!SOURCE_FILE_RE.test(path)) return []
  const readModule = moduleReader(saved)
  const writes = await findSourceWrites(script.body, { args, path, cwd, readModule })
  return writes.filter(({ target }) => isProjectSource(target, cwd))
}

/** Files of any type that are already in the project and that a throwaway script changes. */
function projectFileEdits({ saved = [], ...script }: ScriptSource): Promise<string[]> {
  return findProjectFileEdits({
    ...script,
    unsaved: saved.map(({ path }) => path),
    readModule: moduleReader(saved),
    ignore: isScriptOutput,
  })
}

function listWrites(writes: SourceWrite[], cwd?: string): string {
  // A later patch may arrive from a different working directory. Keep denied paths absolute.
  const lines = writes
    .slice(0, cwd ? writes.length : MAX_LISTED_WRITES)
    .map(({ api, target }) => `  • ${api}(...) → ${cwd ? resolve(cwd, target) : target}`)
  const hidden = writes.length - lines.length
  if (hidden > 0) lines.push(`  • and ${hidden} more`)
  return lines.join("\n")
}

const NATIVE_TOOL_STEPS = [
  "Use the Edit or Write tools instead:",
  "  • Edit tool  — change part of an existing file, one call per change",
  "  • Write tool — create a file, or replace all of its content",
].join("\n")

function denyRun(label: string, writes: SourceWrite[], cwd: string): SwizHookOutput {
  return denyLocked(
    SCRIPT_DENIAL,
    [
      `Detected in ${label}:`,
      listWrites(writes, cwd),
      "",
      "Scripts may still write to temporary, build and generated folders.",
    ].join("\n")
  )
}

function warnSave(label: string, writes: SourceWrite[]): SwizHookOutput {
  return preToolUseAllowWithContext(
    `Running ${label} will be blocked: it writes JavaScript or TypeScript files.`,
    [
      `${label} writes JavaScript or TypeScript files, so running it will be blocked.`,
      "Trying to run it also locks these files to every edit tool until the user's next message.",
      "",
      listWrites(writes),
      "",
      NATIVE_TOOL_STEPS,
    ].join("\n")
  )
}

const SCRIPTS_MAY =
  "Scripts may still create new files. A generator that is committed to the project may still update its own output."

/** Unlike `denyRun`, this leaves the files open to the edit tools, so the work can go on. */
function denyEdits(label: string, files: string[]): SwizHookOutput {
  return preToolUseDeny(
    [
      "Do not use a script to change files that are already in the project.",
      "",
      `Detected in ${label}:`,
      listFiles(files),
      "",
      NATIVE_TOOL_STEPS,
      "",
      `These files are not locked, so make the changes now. ${SCRIPTS_MAY}`,
    ].join("\n")
  )
}

function warnSaveEdits(label: string, files: string[]): SwizHookOutput {
  return preToolUseAllowWithContext(
    `Running ${label} will be blocked: it changes files that are already in the project.`,
    [
      `${label} changes files that are already in the project, so running it will be blocked.`,
      "",
      listFiles(files),
      "",
      NATIVE_TOOL_STEPS,
      "",
      SCRIPTS_MAY,
    ].join("\n")
  )
}

async function denyWrites(label: string, script: ScriptSource): Promise<SwizHookOutput | null> {
  const writes = await projectWrites(script)
  if (writes.length > 0) return denyRun(label, writes, script.cwd)
  const files = await projectFileEdits(script)
  return files.length > 0 ? denyEdits(label, files) : null
}

/** Editing another part of an existing generator should not repeat the warning. */
async function warnNewWrites(script: ScriptSource): Promise<SwizHookOutput | null> {
  const { path } = script
  const writes = await projectWrites(script)
  const files = writes.length > 0 ? [] : await projectFileEdits(script)
  if (writes.length === 0 && files.length === 0) return null

  const existing = { ...script, body: await readScript(path) }
  if (files.length > 0) {
    const known = new Set(await projectFileEdits(existing))
    const added = files.filter((file) => !known.has(file))
    return added.length > 0 ? warnSaveEdits(path, added) : null
  }
  const known = new Set((await projectWrites(existing)).map(({ target }) => target))
  const added = writes.filter(({ target }) => !known.has(target))
  return added.length > 0 ? warnSave(path, added) : null
}

async function evaluateSave(input: unknown): Promise<SwizHookOutput> {
  const parsed = fileEditHookInputSchema.parse(input)
  const tool = parsed.tool_input ?? {}
  const { cwd } = resolveShellCwd({ cwd: parsed.cwd })
  const targets = extractFileEditTargetPaths(tool).filter((target) => SOURCE_FILE_RE.test(target))
  const blocked = await protectedSourceEdit(parsed, cwd, targets)
  if (blocked) return blocked

  if (!tool.file_path || !SCRIPT_FILE_RE.test(tool.file_path) || TEST_FILE_RE.test(tool.file_path))
    return preToolUseAllow("")
  const path = resolve(cwd, tool.file_path)

  const projected = await computeProjectedContent(parsed.tool_name ?? "", path, tool)
  if (!projected) return preToolUseAllow("")
  return (await warnNewWrites({ body: projected, path, cwd })) ?? preToolUseAllow("")
}

interface ShellCommand {
  text: string
  cwd: string
  expand: (word: string) => string
  saved: SavedScript[]
}

async function evaluateRun(
  label: string,
  script: Omit<ScriptSource, "body">
): Promise<SwizHookOutput | null> {
  const { path, saved = [] } = script
  if (TEST_FILE_RE.test(path)) return null
  const bodies = saved.filter((file) => file.path === path).map((file) => file.body)
  if (bodies.length === 0) bodies.push(await readScript(path))
  return await denyWrites(label, { ...script, body: bodies.join("\n") })
}

async function evaluateRuns(command: ShellCommand): Promise<SwizHookOutput | null> {
  const { expand, saved } = command
  let folder = command.cwd
  for (const { args, directory = "." } of shellInvocations(command.text)) {
    const argv = args.map(expand)
    if (argv[0] === "cd" && argv[1]) folder = resolve(folder, argv[1])
    const run = parseScriptRun(argv)
    if (!run?.script) continue
    const cwd = resolve(folder, expand(directory), run.directory ?? ".")
    const path = resolve(cwd, run.script)
    const denial = await evaluateRun(run.script, { path, cwd, args: run.args, saved })
    if (denial) return denial
  }
  return null
}

/** Collect the scripts that heredocs save, and check the ones sent straight to a runtime. */
async function evaluateHeredocs(command: ShellCommand): Promise<SwizHookOutput | null> {
  const { cwd, expand, saved } = command
  for (const { body, header } of splitHeredocBodies(command.text).heredocs) {
    const file = HEREDOC_FILE_RE.exec(header)?.[2]
    if (file) saved.push({ path: resolve(cwd, expand(file)), body })
    const name = file ? null : stdinScriptName(header)
    if (!name) continue
    const script = { body, path: resolve(cwd, name), cwd, saved }
    const denial = await denyWrites("the script on standard input", script)
    if (denial) return denial
  }
  return null
}

async function evaluateSavedScripts({ cwd, saved }: ShellCommand): Promise<SwizHookOutput | null> {
  for (const { path, body } of saved) {
    if (TEST_FILE_RE.test(path)) continue
    const script = { body, path, cwd, saved }
    const writes = await projectWrites(script)
    if (writes.length > 0) return warnSave(path, writes)
    const files = await projectFileEdits(script)
    if (files.length > 0) return warnSaveEdits(path, files)
  }
  return null
}

async function evaluateCommand(input: unknown): Promise<SwizHookOutput> {
  const parsed = shellHookInputSchema.parse(input)
  const text = shellCommandFromInput(parsed.tool_input).normalize("NFKC")
  if (!MAY_INVOLVE_SCRIPT_RE.test(text)) return preToolUseAllow("")

  const { cwd } = resolveShellCwd(parsed)
  const variables = collectVariables(text)
  const expand = (word: string) => expandWord(word, variables)
  const command: ShellCommand = { text, cwd, expand, saved: [] }
  return (
    (await evaluateHeredocs(command)) ??
    (await evaluateRuns(command)) ??
    (await evaluateSavedScripts(command)) ??
    preToolUseAllow("")
  )
}

const pretooluseScriptedSourceEdits: SwizToolHook = {
  name: "pretooluse-scripted-source-edits",
  event: "preToolUse",
  matcher: "Edit|Write|Bash",
  timeout: 5,

  async run(input) {
    const toolName = input.tool_name ?? ""
    if (isShellTool(toolName)) return await evaluateCommand(input)
    if (isFileEditTool(toolName)) return await evaluateSave(input)
    return preToolUseAllow("")
  },
}

export default pretooluseScriptedSourceEdits

if (import.meta.main) await runSwizHookAsMain(pretooluseScriptedSourceEdits)
