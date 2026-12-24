#!/usr/bin/env bun

/**
 * PreToolUse hook: steer agents away from scripts that edit JS/TS files.
 *
 * Saving a script whose Node, Bun or Deno write calls target JS/TS source gets a warning.
 * Running one is denied. Inline `-e` scripts belong to pretooluse-inline-script-write-gate.
 */

import { basename, dirname, resolve } from "node:path"
import { resolveShellCwd } from "../src/cwd.ts"
import { git } from "../src/git-helpers.ts"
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
import { isFileEditTool, isShellTool } from "../src/tool-matchers.ts"
import { shellInvocations } from "../src/utils/dependency-commands.ts"
import { computeProjectedContent } from "../src/utils/edit-projection.ts"
import { splitHeredocBodies } from "../src/utils/shell-heredocs.ts"
import { findSourceWrites, type SourceWrite } from "../src/utils/source-write-detection.ts"
import { isSafeTempPath } from "./pretooluse-banned-commands.ts"

const SCRIPT_FILE_RE = /\.[cm]?[jt]sx?$/
const TEST_FILE_RE = /\.test\.|\.spec\.|__tests__|\/test\//
/** Build output and generated code come from scripts by design. */
const GENERATED_TARGET_RE =
  /(?:^|\/)(?:dist|build|out|coverage|generated|__generated__|\.next|node_modules)\/|\.(?:gen|generated|min|bundle)\.[cm]?[jt]sx?$/
const MAY_INVOLVE_SCRIPT_RE = /\b(?:bun|node|deno|tsx|ts-node)\b|\.[cm]?[jt]sx?\b/
const HEREDOC_FILE_RE =
  /(?:>>?|\btee\s+(?:-a\s+)?)\s*(["']?)([^\s"'|;&<>]+\.[cm]?[jt]sx?)\1(?=\s|$)/

const RUNTIMES = new Set(["bun", "node", "deno", "tsx", "ts-node"])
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
  return argv.findIndex((word, index) => index > 0 && RUNTIMES.has(basename(word)))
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
  if (!RUNTIMES.has(basename(executable))) return null

  const { index, directory } = skipRuntimeFlags(argv, start)
  const script = argv[index] ?? "-"
  const args = argv.slice(index + 1)
  if (script === "-") return { script: null, args, directory }
  if (NON_RUNNING_SUBCOMMANDS.has(script) || !SCRIPT_FILE_RE.test(script)) return null
  return { script, args, directory }
}

/** Expand `~`, `$HOME`, `$TMPDIR`, `$(mktemp)` and variables assigned in the same command. */
function expandWord(word: string, variables: Map<string, string>): string {
  const home = getHomeDirOrNull() ?? "~"
  return word
    .replace(/^~(?=\/)/, () => home)
    .replace(/\$(?:\{(\w+)\}|(\w+))/g, (reference, braced?: string, bare?: string) => {
      return variables.get(braced ?? bare ?? "") ?? reference
    })
    .replace(/^(?:\$\(mktemp\b[^)]*\)|`mktemp\b[^`]*`)/, "/tmp/mktemp")
}

function collectVariables(command: string): Map<string, string> {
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

function isScriptOnStdin(header: string): boolean {
  return shellInvocations(header).some(({ args }) => parseScriptRun(args)?.script === null)
}

async function readScript(path: string): Promise<string> {
  try {
    return await Bun.file(path).text()
  } catch {
    return ""
  }
}

/** A path that starts with an unknown folder cannot be placed, so it counts as project source. */
function isProjectSource(target: string, cwd: string): boolean {
  const path = target.startsWith("…") ? target : resolve(cwd, target)
  return !isSafeTempPath(path) && !GENERATED_TARGET_RE.test(target)
}

/** The JS/TS files a script writes, and the modules that were read to find their paths. */
async function projectWrites(
  script: ScriptSource
): Promise<{ writes: SourceWrite[]; modules: string[] }> {
  const { path, cwd, args = [], saved = [] } = script
  const modules: string[] = []
  const readModule = (module: string) => {
    modules.push(module)
    const body = saved.findLast((file) => file.path === module)?.body
    return body === undefined ? readScript(module) : Promise.resolve(body)
  }
  const writes = await findSourceWrites(script.body, { args, path, cwd, readModule })
  return { writes: writes.filter(({ target }) => isProjectSource(target, cwd)), modules }
}

/** A committed, unmodified script is part of the project, such as a code generator. */
async function isCommitted(path: string): Promise<boolean> {
  const folder = dirname(path)
  if (!(await git(["ls-files", "--", path], folder))) return false
  return (await git(["status", "--porcelain", "--", path], folder)) === ""
}

function listWrites(writes: SourceWrite[]): string {
  const lines = writes
    .slice(0, MAX_LISTED_WRITES)
    .map(({ api, target }) => `  • ${api}(...) → ${target}`)
  const hidden = writes.length - lines.length
  if (hidden > 0) lines.push(`  • and ${hidden} more`)
  return lines.join("\n")
}

const NATIVE_TOOL_STEPS = [
  "Use the Edit or Write tools instead:",
  "  • Edit tool  — change part of an existing file, one call per change",
  "  • Write tool — create a file, or replace all of its content",
].join("\n")

function denyRun(label: string, writes: SourceWrite[]): SwizHookOutput {
  return preToolUseDeny(
    [
      "Do not run scripts that write JavaScript or TypeScript files. These edits skip the checks that run on each Edit and Write.",
      "",
      `Detected in ${label}:`,
      listWrites(writes),
      "",
      NATIVE_TOOL_STEPS,
      "",
      "Scripts may still write to temporary, build and generated folders. Generators already committed to the repository may still run.",
    ].join("\n")
  )
}

function warnSave(label: string, writes: SourceWrite[]): SwizHookOutput {
  return preToolUseAllowWithContext(
    `Running ${label} will be blocked: it writes JavaScript or TypeScript files.`,
    [
      `${label} writes JavaScript or TypeScript files, so running it will be blocked.`,
      "",
      listWrites(writes),
      "",
      NATIVE_TOOL_STEPS,
    ].join("\n")
  )
}

async function evaluateSave(input: unknown): Promise<SwizHookOutput> {
  const parsed = fileEditHookInputSchema.parse(input)
  const path = parsed.tool_input?.file_path ?? ""
  if (!SCRIPT_FILE_RE.test(path) || TEST_FILE_RE.test(path)) return preToolUseAllow("")

  const projected = await computeProjectedContent(
    parsed.tool_name ?? "",
    path,
    parsed.tool_input ?? {}
  )
  if (!projected) return preToolUseAllow("")
  const { cwd } = resolveShellCwd({ cwd: parsed.cwd })
  const { writes } = await projectWrites({ body: projected, path, cwd })
  if (writes.length === 0) return preToolUseAllow("")

  // Editing another part of an existing generator should not repeat the warning.
  const existing = await projectWrites({ body: await readScript(path), path, cwd })
  const known = new Set(existing.writes.map(({ target }) => target))
  const added = writes.filter(({ target }) => !known.has(target))
  return added.length > 0 ? warnSave(path, added) : preToolUseAllow("")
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
  const { writes, modules } = await projectWrites({ ...script, body: bodies.join("\n") })
  if (writes.length === 0) return null
  // A committed patch tool given a new edit list is still a scripted edit.
  const committed = await Promise.all([path, ...modules].map(isCommitted))
  return committed.includes(false) ? denyRun(label, writes) : null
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
    if (file || !isScriptOnStdin(header)) continue
    const { writes } = await projectWrites({ body, path: resolve(cwd, "stdin.ts"), cwd, saved })
    if (writes.length > 0) return denyRun("the script on standard input", writes)
  }
  return null
}

async function evaluateSavedScripts({ cwd, saved }: ShellCommand): Promise<SwizHookOutput | null> {
  for (const { path, body } of saved) {
    if (TEST_FILE_RE.test(path)) continue
    const { writes } = await projectWrites({ body, path, cwd, saved })
    if (writes.length > 0) return warnSave(path, writes)
  }
  return null
}

async function evaluateCommand(input: unknown): Promise<SwizHookOutput> {
  const parsed = shellHookInputSchema.parse(input)
  const text = parsed.tool_input?.command ?? ""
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
