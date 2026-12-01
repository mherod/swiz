#!/usr/bin/env bun
/** Require a command-scoped registry for dependency installs, unless explicitly offline. */

import { basename } from "node:path"
import { extractExecutableSubcommands, normalizeCommand } from "../src/command-utils.ts"
import { preToolUseDeny, runSwizHookAsMain, type SwizShellHook } from "../src/SwizHook.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import { type ShellHeredoc, splitHeredocBodies } from "../src/utils/shell-heredocs.ts"
import {
  splitShellSegments,
  tokenizeShellSegment,
  tokenizeShellSegmentWithSpans,
} from "../src/utils/shell-patterns.ts"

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

interface Invocation {
  manager: string
  command: string
}

/** Remove comments before splitting, so flags and separators in comments remain inert. */
function withoutComments(command: string): string {
  return command.replace(
    /("(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S])|(^|[\s;|&()])#[^\n]*/g,
    (_match, quoted: string | undefined, boundary: string | undefined) => quoted ?? boundary ?? ""
  )
}

/** Redirect destinations are shell data, even when their filename looks like an option. */
function redirectParts(raw: string): { argument: string; needsTarget: boolean } | null {
  const syntax = /("(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S])|([<>]+[&|]?)/g
  const redirect = [...raw.matchAll(syntax)].find((match) => match[2])
  if (!redirect) return null
  const prefix = raw.slice(0, redirect.index)
  return {
    argument: /^\d*$/.test(prefix) ? "" : prefix,
    needsTarget: redirect.index + redirect[0].length === raw.length,
  }
}

function commandTokens(segment: string): string[] {
  const tokens: string[] = []
  const spans = tokenizeShellSegmentWithSpans(segment)
  for (let index = 0; index < spans.length; index++) {
    const span = spans[index]!
    const raw = segment.slice(span.start, span.end)
    const redirect = redirectParts(raw)
    if (redirect) {
      tokens.push(...tokenizeShellSegment(redirect.argument))
      if (redirect.needsTarget) index++
    } else {
      tokens.push(span.value)
    }
  }
  while (SHELL_PREFIXES.has(tokens[0] ?? "")) tokens.shift()
  if (tokens[0]) tokens[0] = tokens[0].replace(/^\(+/, "")
  if (tokens.length) tokens[tokens.length - 1] = tokens.at(-1)!.replace(/\)+$/, "")
  return tokens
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

function unwrap(
  tokens: string[],
  inheritedEnv?: Map<string, string>
): { args: string[]; env: Map<string, string> } | null {
  const env = new Map(inheritedEnv)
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
    index = next
  }
  return { args: tokens.slice(index), env }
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

function shellCommandBody(args: string[]): string | null {
  const inlineCommand = args.find((arg) => arg.startsWith("--command="))
  if (inlineCommand) return inlineCommand.slice(10)
  const flagIndex = args.findIndex((arg) => /^-[^-]*c/.test(arg) || arg === "--command")
  return flagIndex < 0 ? null : (args[flagIndex + 1] ?? null)
}

function inspectTokens(
  tokens: string[],
  depth: number,
  inheritedEnv?: Map<string, string>
): Invocation | null {
  const unwrapped = unwrap(tokens, inheritedEnv)
  if (!unwrapped) return null
  const [executable, ...args] = unwrapped.args
  const manager = basename(executable ?? "")
  if (SHELLS.has(manager)) {
    const body = shellCommandBody(args)
    return body === null ? null : findInstallWithoutRegistry(body, depth + 1, unwrapped.env)
  }
  if (!Object.hasOwn(INSTALL_COMMANDS, manager)) return null
  const options = installOptions(manager, args)
  const subcommand = installSubcommand(manager, options.positionals)
  if (
    !subcommand ||
    options.help ||
    explicitRegistry(manager, options, unwrapped.env) ||
    offlineInstall(manager, options, unwrapped.env)
  )
    return null
  return { manager, command: `${manager} ${subcommand}` }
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

/** Inspect each actual invocation separately; quoted examples and heredoc data are inert. */
export function findInstallWithoutRegistry(
  command: string,
  depth = 0,
  inheritedEnv?: Map<string, string>
): Invocation | null {
  if (depth > MAX_DEPTH) return null
  const parsed = splitHeredocBodies(command)
  const normalized = withoutComments(normalizeCommand(parsed.command))
  const bodies = [
    ...extractExecutableSubcommands(normalized),
    ...parsed.heredocs.flatMap(heredocCommands),
  ]
  for (const body of bodies) {
    const violation = findInstallWithoutRegistry(body, depth + 1, inheritedEnv)
    if (violation) return violation
  }
  for (const segment of splitShellSegments(normalized)) {
    const violation = inspectTokens(commandTokens(segment), depth, inheritedEnv)
    if (violation) return violation
  }
  return null
}

const hook: SwizShellHook = {
  name: "pretooluse-install-registry",
  event: "preToolUse",
  matcher: "Bash",
  timeout: 5,
  run(input) {
    if (!isShellTool(input.tool_name ?? "")) return {}
    const violation = findInstallWithoutRegistry(input.tool_input?.command ?? "")
    if (!violation) return {}
    return preToolUseDeny(
      [
        `Blocked ${violation.command}: dependency installs must specify a registry in the command invocation.`,
        "Use --registry=<registry-url> (or --registry <registry-url>) on each install command; choose the registry appropriate for this project.",
        "For modern Yarn, use YARN_NPM_REGISTRY_SERVER=<registry-url> yarn install.",
        "Offline installs are allowed with --offline, or YARN_ENABLE_NETWORK=0 yarn install. --prefer-offline and --frozen-lockfile alone can still access the network.",
        "To reuse compatible dependencies from an existing worktree checkout without an online registry, copy its node_modules with:",
        '  ditto "/path/to/existing-worktree/node_modules" "/path/to/current-worktree/node_modules"',
        "Use a checkout with the same lockfile, platform, and runtime; verify any workspace symlinks still point to the intended checkout.",
      ].join("\n\n")
    )
  },
}

export default hook

if (import.meta.main) await runSwizHookAsMain(hook)
