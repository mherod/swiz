/** Parse executable dependency commands without treating quoted shell data as commands. */

import { basename } from "node:path"
import { extractExecutableSubcommands, normalizeCommand } from "../command-utils.ts"
import { type ShellHeredoc, splitHeredocBodies } from "./shell-heredocs.ts"
import {
  splitShellSegments,
  tokenizeShellSegment,
  tokenizeShellSegmentWithSpans,
} from "./shell-patterns.ts"

const INSTALL_COMMANDS: Record<string, ReadonlySet<string>> = {
  npm: new Set([
    "install",
    "i",
    "in",
    "ins",
    "inst",
    "insta",
    "instal",
    "add",
    "ci",
    "ic",
    "clean-install",
    "install-clean",
    "install-test",
    "it",
    "clean-install-test",
    "cit",
  ]),
  yarn: new Set(["install", "add"]),
  pnpm: new Set(["install", "i", "add"]),
  bun: new Set(["install", "i", "add", "a", "ci"]),
}
const RUNNER_ALIASES: Record<string, string> = {
  npx: "npm",
  pnpx: "pnpm",
  pnx: "pnpm",
  bunx: "bun",
}
const RUNNER_COMMANDS: Record<string, ReadonlySet<string>> = {
  npm: new Set(["exec", "x"]),
  pnpm: new Set(["dlx"]),
  yarn: new Set(["dlx"]),
  bun: new Set(["x"]),
}
const RUNNER_VALUE_OPTIONS = new Set([
  "--call",
  "--shell",
  "--script-shell",
  "--env-file",
  "--minimum-release-age",
  "--minimum-release-age-exclude",
  "--allow-build",
  "--cpu",
  "--os",
  "--libc",
  "--ca",
  "--cafile",
  "--node-options",
])
const VALUE_OPTIONS = new Set([
  "--registry",
  "--prefix",
  "--cwd",
  "--dir",
  "-C",
  "--filter",
  "--filter-prod",
  "-F",
  "--config",
  "-c",
  "--userconfig",
  "--cache",
  "--cache-dir",
  "--cache-folder",
  "--store-dir",
  "--virtual-store-dir",
  "--lockfile-dir",
  "--reporter",
  "--loglevel",
  "--mutex",
  "--modules-folder",
  "--network-concurrency",
])
const WRAPPER_OPTIONS: Record<string, ReadonlySet<string>> = {
  command: new Set(),
  exec: new Set(["-a"]),
  env: new Set(["-u", "--unset", "-C", "--chdir"]),
  sudo: new Set(["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt"]),
  nice: new Set(["-n", "--adjustment"]),
  nohup: new Set(),
  time: new Set(["-o", "--output", "-f", "--format"]),
  corepack: new Set(),
}
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"])
const SHELL_PREFIXES = new Set([
  "!",
  "{",
  "(",
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
])
const ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s
const MAX_DEPTH = 6

export interface ShellInvocation {
  args: string[]
  env: Map<string, string>
  /** Folder set by `env -C`, as typed. */
  directory?: string
  /** Files written by output redirects, as typed. Absent when there are none. */
  outputs?: string[]
}

export interface PackageInstall {
  manager: string
  command: string
  offline: boolean
  explicitRegistry: boolean
}

/** Remove comments before splitting, so flags and separators in comments remain inert. */
function withoutComments(command: string): string {
  return command.replace(
    /("(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S])|(^|[\s;|&()])#[^\n]*/g,
    (_match, quoted: string | undefined, boundary: string | undefined) => quoted ?? boundary ?? ""
  )
}

interface Redirect {
  argument: string
  operator: string
  /** Target attached to the operator, as in `>file`. Empty when it is the next word. */
  target: string
}

/** Redirect destinations are shell data, even when their filename looks like an option. */
function redirectParts(raw: string): Redirect | null {
  const syntax = /("(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S])|([<>]+[&|]?)/g
  const redirect = [...raw.matchAll(syntax)].find((match) => match[2])
  if (!redirect) return null
  const prefix = raw.slice(0, redirect.index)
  return {
    argument: /^\d*$/.test(prefix) ? "" : prefix,
    operator: redirect[0],
    target: raw.slice(redirect.index + redirect[0].length),
  }
}

/** The file an output redirect writes. `2>&1` and `>&-` name no file. */
function outputFile(operator: string, target: string): string | null {
  if (!operator.includes(">")) return null
  if (operator.endsWith("&") && /^(?:\d+|-)$/.test(target)) return null
  return target || null
}

/** Drop `if`, `{`, `(` and similar syntax around a command. */
function withoutGrouping(words: string[]): string[] {
  const start = words.findIndex((word) => !SHELL_PREFIXES.has(word))
  const tokens = start < 0 ? [] : words.slice(start)
  if (tokens[0]) tokens[0] = tokens[0].replace(/^\(+/, "")
  return tokens
}

function commandWords(segment: string): { tokens: string[]; outputs: string[] } {
  const tokens: string[] = []
  const outputs: string[] = []
  // Strip closing group syntax before unquoting, or (bun -e 'f()') loses both parentheses.
  const spans = tokenizeShellSegmentWithSpans(segment.replace(/(?<!\\)\)+$/, ""))
  for (let index = 0; index < spans.length; index++) {
    const span = spans[index]!
    const raw = segment.slice(span.start, span.end)
    const redirect = redirectParts(raw)
    if (redirect) {
      tokens.push(...tokenizeShellSegment(redirect.argument))
      const attached = tokenizeShellSegment(redirect.target)[0]
      const output = outputFile(redirect.operator, attached ?? spans[index + 1]?.value ?? "")
      if (output) outputs.push(output)
      if (!redirect.target) index++
    } else {
      tokens.push(span.value)
    }
  }
  return { tokens: withoutGrouping(tokens), outputs }
}

function commandTokens(segment: string): string[] {
  return commandWords(segment).tokens
}

function updateWrapperEnvironment(flag: string, value: string, env: Map<string, string>): void {
  if (flag === "-i" || flag === "--ignore-environment") env.clear()
  if (flag === "-u" || flag === "--unset") env.delete(value)
  if (flag.startsWith("--unset=")) env.delete(flag.slice(8))
}

function envWrapperOption(
  tokens: string[],
  index: number,
  flag: string,
  env: Map<string, string>
): number | null {
  updateWrapperEnvironment(flag, tokens[index] ?? "", env)
  if (!["-S", "--split-string"].includes(flag)) return null
  const expanded = tokenizeShellSegment(tokens[index] ?? "")
  tokens.splice(index - 1, 2, ...expanded)
  return index - 1
}

function skipWrapperOptions(
  tokens: string[],
  index: number,
  wrapper: string,
  env: Map<string, string>
): number | null {
  const options = WRAPPER_OPTIONS[wrapper]!
  while (tokens[index]?.startsWith("-")) {
    const flag = tokens[index++]!
    if (flag === "--") break
    if (wrapper === "env") {
      const expanded = envWrapperOption(tokens, index, flag, env)
      if (expanded !== null) return expanded
    }
    if (wrapper === "command" && /^-[vV]$/.test(flag)) return null
    if (options.has(flag)) index++
  }
  return index
}

function chdirOption(options: string[]): string | undefined {
  const joined = options.find((option) => option.startsWith("--chdir="))
  if (joined) return joined.slice("--chdir=".length)
  const index = options.findIndex((option) => option === "-C" || option === "--chdir")
  return index < 0 ? undefined : options[index + 1]
}

function unwrap(tokens: string[], inheritedEnv?: Map<string, string>): ShellInvocation | null {
  const env = new Map(inheritedEnv)
  let directory: string | undefined
  let index = 0
  while (index < tokens.length) {
    const assignment = ASSIGNMENT_RE.exec(tokens[index]!)
    if (assignment) {
      env.set(assignment[1]!, assignment[2]!)
      index++
      continue
    }
    const wrapper = basename(tokens[index]!)
    if (!Object.hasOwn(WRAPPER_OPTIONS, wrapper)) break
    const next = skipWrapperOptions(tokens, index + 1, wrapper, env)
    if (next === null) return null
    if (wrapper === "env") directory = chdirOption(tokens.slice(index + 1, next)) ?? directory
    index = next
    if (wrapper === "corepack" && tokens[index]) {
      tokens[index] = tokens[index]!.replace(/^(npm|npx|pnpm|pnpx|yarn)@[^/\\]+$/, "$1")
    }
  }
  return { args: tokens.slice(index), env, ...(directory && { directory }) }
}

interface InstallOptions {
  positionals: string[]
  registry?: string
  offline?: boolean
  help: boolean
}

function offlineOption(args: string[], index: number, result: InstallOptions): number {
  const arg = args[index]!
  let value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : "true"
  if (!arg.includes("=") && /^(?:true|false|0|1)$/.test(args[index + 1] ?? "")) {
    value = args[++index]!
  }
  result.offline = !arg.startsWith("--no-") && /^(?:true|1)$/.test(value)
  return index
}

function takesValue(manager: string, flag: string): boolean {
  return VALUE_OPTIONS.has(flag) || (manager === "npm" && ["-w", "--workspace"].includes(flag))
}

function installOption(
  manager: string,
  args: string[],
  index: number,
  result: InstallOptions
): number {
  const arg = args[index]!
  const equal = arg.indexOf("=")
  const flag = equal < 0 ? arg : arg.slice(0, equal)
  if (flag === "--offline" || flag === "--no-offline") return offlineOption(args, index, result)
  if (takesValue(manager, flag)) {
    const value = equal < 0 ? (args[++index] ?? "") : arg.slice(equal + 1)
    if (flag === "--registry") result.registry = value
  } else if (["--help", "-h", "--version"].includes(arg)) {
    result.help = true
  } else if (!arg.startsWith("-")) {
    result.positionals.push(arg)
  }
  return index
}

function installOptions(manager: string, args: string[]): InstallOptions {
  const result: InstallOptions = { positionals: [], help: false }
  if (args.length === 1 && args[0] === "-v") result.help = true
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--") {
      result.positionals.push(...args.slice(index + 1))
      break
    }
    index = installOption(manager, args, index, result)
  }
  return result
}

function installSubcommand(manager: string, positionals: string[]): string | null {
  let index = 0
  if (manager === "yarn") {
    if (positionals[0] === "global") index = 1
    if (positionals[0] === "workspace") index = 2
  }
  if (manager === "pnpm" && positionals[0] === "recursive") index = 1
  const subcommand = positionals[index] ?? (manager === "yarn" ? "install" : "")
  return INSTALL_COMMANDS[manager]?.has(subcommand) ? subcommand : null
}

function explicitRegistry(
  manager: string,
  options: InstallOptions,
  env: Map<string, string>
): boolean {
  const registry =
    options.registry ??
    (manager === "yarn"
      ? (env.get("YARN_NPM_REGISTRY_SERVER") ?? env.get("YARN_REGISTRY"))
      : (env.get("npm_config_registry") ?? env.get("NPM_CONFIG_REGISTRY")))
  return !!registry?.trim() && !registry.startsWith("-")
}

function offlineInstall(
  manager: string,
  options: InstallOptions,
  env: Map<string, string>
): boolean {
  if (options.offline !== undefined) return options.offline
  if (manager === "yarn") {
    return (
      /^(?:false|0)$/.test(env.get("YARN_ENABLE_NETWORK") ?? "") ||
      /^(?:true|1)$/.test(env.get("YARN_ENABLE_OFFLINE_MODE") ?? "")
    )
  }
  return (
    (manager === "npm" || manager === "pnpm") &&
    /^(?:true|1)$/.test(env.get("npm_config_offline") ?? env.get("NPM_CONFIG_OFFLINE") ?? "")
  )
}

interface RunnerInvocation {
  executable: string
  manager: string
  command: string
  args: string[]
}

interface RunnerOptions extends InstallOptions {
  packages: boolean
  localOnly: boolean
}

function emptyRunnerOptions(): RunnerOptions {
  return { positionals: [], help: false, packages: false, localOnly: false }
}

function runnerPackageOption(executable: string, arg: string): "value" | "attached" | null {
  if (arg === "--package") return "value"
  if (arg.startsWith("--package=")) return "attached"
  if (!["npx", "bunx", "bun", "yarn"].includes(executable)) return null
  if (arg === "-p") return "value"
  return arg.startsWith("-p") && arg.length > 2 ? "attached" : null
}

function runnerOption(
  runner: Pick<RunnerInvocation, "executable" | "manager">,
  args: string[],
  index: number,
  result: RunnerOptions
): number {
  const arg = args[index]!
  const flag = arg.split("=", 1)[0]!
  const packageOption = runnerPackageOption(runner.executable, arg)
  if (packageOption) {
    result.packages = true
    return packageOption === "value" ? index + 1 : index
  }
  if (RUNNER_VALUE_OPTIONS.has(flag)) {
    return arg.includes("=") ? index : index + 1
  }
  if (runner.manager === "pnpm" && flag === "-c") return index
  // npm's --no-install becomes --no, but can fetch manifests before refusing installation.
  if (runner.manager === "bun" && arg === "--no-install") result.localOnly = true
  if (arg === "-v") result.help = true
  return installOption(runner.manager, args, index, result)
}

function runnerInvocation(executable: string, args: string[]): RunnerInvocation | null {
  if (Object.hasOwn(RUNNER_ALIASES, executable)) {
    return { executable, manager: RUNNER_ALIASES[executable]!, command: executable, args }
  }
  if (!Object.hasOwn(RUNNER_COMMANDS, executable)) return null
  const runner = { executable, manager: executable }
  const options = emptyRunnerOptions()
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg !== "--" && arg.startsWith("-")) {
      index = runnerOption(runner, args, index, options)
      continue
    }
    const commandIndex = arg === "--" ? index + 1 : index
    const command = args[commandIndex] ?? ""
    if (!RUNNER_COMMANDS[executable]!.has(command)) return null
    return {
      ...runner,
      command: `${executable} ${command}`,
      args: [...args.slice(0, commandIndex), ...args.slice(commandIndex + 1)],
    }
  }
  return null
}

/** Runners pass trailing flags to the child; npm exec alone parses flags until `--`. */
function runnerOptions(runner: RunnerInvocation): RunnerOptions {
  const result = emptyRunnerOptions()
  for (let index = 0; index < runner.args.length; index++) {
    const arg = runner.args[index]!
    if (arg === "--") {
      result.positionals.push(...runner.args.slice(index + 1))
      break
    }
    if (!arg.startsWith("-")) {
      result.positionals.push(arg)
      if (runner.executable !== "npm") break
    } else {
      index = runnerOption(runner, runner.args, index, result)
    }
  }
  return result
}

function runnerInstall(runner: RunnerInvocation, env: Map<string, string>): PackageInstall | null {
  const options = runnerOptions(runner)
  if (options.help || (!options.packages && options.positionals.length === 0)) return null
  // Modern Yarn dlx uses network settings, not Classic Yarn's --offline install flag.
  if (runner.manager === "yarn") options.offline = undefined
  return {
    manager: runner.manager,
    command: runner.command,
    offline: options.localOnly || offlineInstall(runner.manager, options, env),
    explicitRegistry: explicitRegistry(runner.manager, options, env),
  }
}

const SHELL_VALUE_OPTIONS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"])

function shellCommandBody(args: string[]): string | null {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    // After a script path, -c belongs to the script (for example, a gh comment).
    if (arg === "--" || !/^[-+]./.test(arg)) break
    if (arg.startsWith("--command=")) return arg.slice(10)
    if (/^-[^-]*c/.test(arg) || arg === "--command") return args[index + 1] ?? null
    if (SHELL_VALUE_OPTIONS.has(arg)) index++
  }
  return null
}

/** Boomerang forwards only explicit --env values; the caller's environment is not inherited. */
function boomerangChild(executable: string, args: string[]): ShellInvocation | null {
  if (basename(executable) !== "swiz" || args[0] !== "boomerang") return null
  const env = new Map<string, string>()
  for (let index = 1; index < args.length; index++) {
    const flag = args[index]!
    if (flag === "--") return { args: args.slice(index + 1), env }
    if (!["--request-id", "--cwd", "--timeout", "--env"].includes(flag)) return null
    const value = args[++index]
    if (value === undefined) return null
    if (flag === "--env") {
      const assignment = ASSIGNMENT_RE.exec(value)
      if (!assignment) return null
      env.set(assignment[1]!, assignment[2]!)
    }
  }
  return null
}

function inspectTokens(
  tokens: string[],
  depth: number,
  inheritedEnv?: Map<string, string>
): ShellInvocation[] {
  const unwrapped = unwrap(tokens, inheritedEnv)
  if (!unwrapped) return []
  const [executable, ...args] = unwrapped.args
  const child = boomerangChild(executable ?? "", args)
  if (child && depth < MAX_DEPTH) return inspectTokens(child.args, depth + 1, child.env)
  if (executable === "eval") {
    const body = args[0] === "--" ? args.slice(1) : args
    return shellInvocations(body.join(" "), depth + 1, unwrapped.env)
  }
  if (SHELLS.has(basename(executable ?? ""))) {
    const body = shellCommandBody(args)
    return body === null ? [unwrapped] : shellInvocations(body, depth + 1, unwrapped.env)
  }
  return [unwrapped]
}

export function packageInstall(invocation: ShellInvocation): PackageInstall | null {
  const [executable, ...args] = invocation.args
  // Bun's npm package uses bun.exe on Unix too; keep the same install policy.
  const filename = basename(executable ?? "")
  const manager = filename.endsWith(".exe") ? filename.slice(0, -4) : filename
  const runner = runnerInvocation(manager, args)
  if (runner) return runnerInstall(runner, invocation.env)
  if (!Object.hasOwn(INSTALL_COMMANDS, manager)) return null
  const options = installOptions(manager, args)
  const subcommand = installSubcommand(manager, options.positionals)
  if (!subcommand || options.help) return null
  return {
    manager,
    command: `${manager} ${subcommand}`,
    offline: offlineInstall(manager, options, invocation.env),
    explicitRegistry: explicitRegistry(manager, options, invocation.env),
  }
}

function heredocCommands(heredoc: ShellHeredoc): string[] {
  const shellInput = splitShellSegments(heredoc.header).some((segment) => {
    const executable = unwrap(commandTokens(segment))?.args[0] ?? ""
    return SHELLS.has(basename(executable))
  })
  if (shellInput) return [heredoc.body]
  if (heredoc.quoted) return []
  return [...heredoc.body.matchAll(/(?<!\\)\$\(([^()]*)\)|(?<!\\)`([^`]*)`/g)].map(
    (match) => match[1] ?? match[2] ?? ""
  )
}

/** A redirect on a nested shell applies to all of its commands, so record it on the first. */
function segmentInvocations(
  segment: string,
  depth: number,
  inheritedEnv?: Map<string, string>
): ShellInvocation[] {
  const { tokens, outputs } = commandWords(segment)
  const [first, ...rest] = inspectTokens(tokens, depth, inheritedEnv)
  if (!first) return []
  if (outputs.length === 0) return [first, ...rest]
  return [{ ...first, outputs: [...(first.outputs ?? []), ...outputs] }, ...rest]
}

/** Inspect actual invocations; quoted examples, comments and heredoc data stay inert. */
export function shellInvocations(
  command: string,
  depth = 0,
  inheritedEnv?: Map<string, string>
): ShellInvocation[] {
  if (depth > MAX_DEPTH) return []
  const parsed = splitHeredocBodies(command)
  const normalized = withoutComments(normalizeCommand(parsed.command))
  const bodies = [
    ...extractExecutableSubcommands(normalized),
    ...parsed.heredocs.flatMap(heredocCommands),
  ]
  return [
    ...bodies.flatMap((body) => shellInvocations(body, depth + 1, inheritedEnv)),
    ...splitShellSegments(normalized).flatMap((segment) =>
      segmentInvocations(segment, depth, inheritedEnv)
    ),
  ]
}

export function findInstallWithoutRegistry(command: string): PackageInstall | null {
  for (const invocation of shellInvocations(command)) {
    const install = packageInstall(invocation)
    if (install && !install.offline && !install.explicitRegistry) return install
  }
  return null
}
