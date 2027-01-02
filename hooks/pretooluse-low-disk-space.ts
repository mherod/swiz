#!/usr/bin/env bun

/**
 * PreToolUse hook: require disk and memory headroom for the same launches.
 * Keep the existing hook identifier for settings, installations and telemetry.
 *
 * Covers `pnpm dev`, `pnpm build`, `pnpm link`, `pnpm typecheck`, `pnpm lint`, and common
 * equivalents (other package managers, monorepo orchestrators, task runners,
 * direct compilers/bundlers/linters, `node_modules/.bin` paths, command
 * wrappers, nested shells, command substitutions and literal Codex tool calls).
 *
 * Dual-mode: exports a SwizToolHook for inline dispatch and remains
 * executable as a standalone script for backwards compatibility and testing.
 */

import { basename } from "node:path"
import { extractExecutableSubcommands, normalizeCommand } from "../src/command-utils.ts"
import { resolveSpawnCwd } from "../src/cwd.ts"
import type { SwizHookOutput, SwizToolHook } from "../src/SwizHook.ts"
import type { ToolHookInput } from "../src/schemas.ts"
import { EMPTY_TRASH_ADVICE } from "../src/utils/disk-recovery.ts"
import {
  type FreeDiskBytesReader,
  formatFreeSpace,
  getFreeDiskBytes,
  MIN_FREE_DISK_BYTES,
  MIN_FREE_DISK_LABEL,
  MIN_FREE_DISK_SPACE,
} from "../src/utils/disk-space.ts"
import { extractInlineShellCommands } from "../src/utils/inline-shell-commands.ts"
import {
  checkLaunchResources,
  memoryShortageMessage,
  type ResourceProbes,
  type ResourceReadings,
  type ResourceShortage,
} from "../src/utils/launch-resources.ts"
import { shellExecutions } from "../src/utils/shell-execution.ts"
import { type ShellHeredoc, splitHeredocBodies } from "../src/utils/shell-heredocs.ts"
import {
  quotePosixShellArg,
  splitShellSegments,
  tokenizeShellSegment,
} from "../src/utils/shell-patterns.ts"

export { type FreeDiskBytesReader, getFreeDiskBytes, MIN_FREE_DISK_BYTES }

export type DiskHeavyCategory = "dev" | "build" | "link" | "typecheck" | "lint"

export interface MatchedDiskHeavyCommand {
  category: DiskHeavyCategory
  invocation: string
}

const MAX_RECURSION_DEPTH = 6
const SHELL_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const REDIRECT_TOKEN_RE = /^(\d*(>>|>&|<&|>\||<>|>|<)|&>>?)(.*)$/
const HEREDOC_SUBCOMMAND_RE = /(?<!\\)(?:\\\\)*(?:\$\(([^()]*)\)|`([^`]*)`)/g
const PATH_PREFIX_SUB_RE = /(?:"(?:\$\([^()]*\)|`[^`]*`)"|\$\([^()]*\)|`[^`]*`)(?=\/)/g
const SHELL_KEYWORDS = new Set([
  "!",
  "{",
  "(",
  "then",
  "do",
  "else",
  "elif",
  "if",
  "while",
  "until",
])
const SHELL_EXECUTABLES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "pwsh",
  "powershell",
])
const INLINE_RUNTIMES = new Set(["bun", "node", "deno", "python", "python3", "tsx", "ts-node"])

const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  exec: new Set(["-a"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "-P", "-u"]),
  stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  sudo: new Set(["-u", "--user", "-g", "--group", "-C", "-D", "--chdir", "-p", "-h", "-r", "-t"]),
  doas: new Set(["-u", "-C"]),
  caffeinate: new Set(["-t", "-w"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  gtimeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  watch: new Set(["-n", "--interval", "-d", "--differences"]),
  dotenv: new Set(["-e", "-v", "-p", "-c"]),
  dotenvx: new Set(["-f", "--env-file", "-fk", "--env-keys-file", "-e", "--env"]),
  xcrun: new Set(["--sdk", "-sdk", "--toolchain", "-toolchain"]),
  xargs: new Set(["-I", "-J", "-L", "-n", "-P", "-s", "-d", "-E", "--max-args", "--max-procs"]),
}

const SIMPLE_WRAPPERS = new Set([
  "builtin",
  "caffeinate",
  "chronic",
  "command",
  "corepack",
  "cross-env",
  "cross-env-shell",
  "doas",
  "dotenv",
  "dotenvx",
  "env",
  "exec",
  "gtimeout",
  "ionice",
  "nice",
  "nohup",
  "setsid",
  "stdbuf",
  "sudo",
  "time",
  "timeout",
  "unbuffer",
  "watch",
  "xargs",
  "xcrun",
])

const PM_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  pnpm: new Set([
    "-C",
    "--dir",
    "--filter",
    "-F",
    "--filter-prod",
    "--workspace-concurrency",
    "--reporter",
    "--loglevel",
    "--config",
    "--store-dir",
    "--virtual-store-dir",
    "--prefix",
    "--package",
    "-p",
  ]),
  npm: new Set([
    "--prefix",
    "-C",
    "-w",
    "--workspace",
    "--loglevel",
    "--registry",
    "--cache",
    "--userconfig",
    "-p",
    "--package",
  ]),
  yarn: new Set(["--cwd", "--mode", "--registry", "-p", "--package"]),
  foreach: new Set(["-j", "--jobs", "--from", "--include", "--exclude"]),
  bun: new Set(["--cwd", "--filter", "-F", "--config", "-c", "--env-file", "--preload", "-r"]),
  npx: new Set([
    "-p",
    "--package",
    "--registry",
    "--cache",
    "--userconfig",
    "--prefix",
    "-w",
    "--workspace",
  ]),
  pnpx: new Set(["-p", "--package", "--registry", "--cache", "--userconfig"]),
  bunx: new Set(["-p", "--package"]),
  turbo: new Set([
    "--filter",
    "-F",
    "--concurrency",
    "--cache-dir",
    "--cwd",
    "--env-mode",
    "--framework-inference",
    "--log-order",
    "--log-prefix",
    "--output-logs",
    "--remote-cache-timeout",
    "--summarize",
    "--team",
    "--token",
    "--api",
    "--ui",
    "--verbosity",
  ]),
  nx: new Set([
    "-p",
    "--projects",
    "-t",
    "--target",
    "--targets",
    "-c",
    "--configuration",
    "--base",
    "--head",
  ]),
  lerna: new Set(["--scope", "--ignore", "--since", "--concurrency", "--loglevel"]),
  moon: new Set(["--concurrency", "--log", "--cache"]),
  make: new Set([
    "-f",
    "--file",
    "--makefile",
    "-C",
    "--directory",
    "-j",
    "--jobs",
    "-I",
    "-o",
    "-W",
  ]),
  just: new Set(["-f", "--justfile", "-d", "--working-directory", "--set"]),
  task: new Set(["-t", "--taskfile", "-d", "--dir", "-o", "--output"]),
  node: new Set(["-r", "--require", "--import", "--loader", "--conditions", "-C", "--env-file"]),
  swift: new Set(["--package-path", "--scratch-path", "--configuration", "-c"]),
  cargo: new Set(["--config", "-Z", "-C"]),
  biome: new Set(["--config-path", "--colors", "--reporter"]),
  gradle: new Set(["-p", "--project-dir", "-x", "--exclude-task", "-g", "--gradle-user-home"]),
}

const ALWAYS_TYPECHECK_TOOLS = new Set([
  "tsc",
  "tsgo",
  "vue-tsc",
  "svelte-check",
  "pyright",
  "basedpyright",
  "mypy",
  "tsc-files",
])

const ALWAYS_LINT_TOOLS = new Set([
  "eslint",
  "eslint_d",
  "oxlint",
  "stylelint",
  "tslint",
  "golangci-lint",
  "lint-staged",
  "swiftlint",
  "clippy-driver",
])

const LINK_TOOLS = new Set([
  "ld",
  "ld64",
  "ld.lld",
  "ld.gold",
  "ld.bfd",
  "lld",
  "lld-link",
  "ld64.lld",
  "wasm-ld",
  "rust-lld",
  "mold",
])

const ALWAYS_BUILD_TOOLS = new Set([
  "webpack",
  "webpack-cli",
  "esbuild",
  "rollup",
  "tsup",
  "tsdown",
  "unbuild",
  "microbundle",
  "pkgroll",
  "swc",
  "babel",
  "build-storybook",
  "clang",
  "clang++",
  "cc",
  "c++",
  "gcc",
  "g++",
  "javac",
  "kotlinc",
  "rustc",
  "ninja",
])

const ALWAYS_DEV_TOOLS = new Set(["webpack-dev-server", "start-storybook", "turbopack"])

const SUBCOMMAND_TOOL_RULES: Record<string, Readonly<Record<string, DiskHeavyCategory>>> = {
  next: { dev: "dev", build: "build", lint: "lint", typegen: "typecheck" },
  nuxt: { dev: "dev", build: "build", generate: "build", prepare: "build", typecheck: "typecheck" },
  nuxi: { dev: "dev", build: "build", generate: "build", prepare: "build", typecheck: "typecheck" },
  astro: { dev: "dev", preview: "dev", build: "build", check: "typecheck" },
  remix: { dev: "dev", "vite:dev": "dev", build: "build", "vite:build": "build" },
  "react-router": { dev: "dev", build: "build", typegen: "typecheck" },
  "svelte-kit": { sync: "build" },
  rsbuild: { dev: "dev", preview: "dev", build: "build" },
  storybook: { dev: "dev", build: "build" },
  gatsby: { develop: "dev", serve: "dev", build: "build" },
  docusaurus: { start: "dev", serve: "dev", build: "build" },
  vitepress: { dev: "dev", preview: "dev", build: "build" },
  expo: {
    start: "dev",
    export: "build",
    prebuild: "build",
    "run:ios": "build",
    "run:android": "build",
  },
  ng: { serve: "dev", s: "dev", build: "build", b: "build", lint: "lint" },
  nest: { start: "dev", build: "build" },
  biome: { check: "lint", lint: "lint", ci: "lint" },
  ruff: { check: "lint" },
  ty: { check: "typecheck" },
  swift: { build: "build", run: "build" },
  bazel: { build: "build" },
  bazelisk: { build: "build" },
  zig: { build: "build", "build-exe": "build", "build-lib": "build", "build-obj": "build" },
  cargo: { build: "build", b: "build", check: "typecheck", c: "typecheck", clippy: "lint" },
  go: { build: "build", vet: "lint" },
  dotnet: { build: "build" },
  mvn: { compile: "build", package: "build", install: "build", verify: "build" },
  mvnw: { compile: "build", package: "build", install: "build", verify: "build" },
}

const PACKAGE_TO_BINARY: Readonly<Record<string, string>> = {
  "@biomejs/biome": "biome",
  "@typescript/native-preview": "tsgo",
  typescript: "tsc",
  "@angular/cli": "ng",
  "@nestjs/cli": "nest",
}

const DEV_SCRIPT_RE = /^(?:dev(?:[:_-].+)?|.+[:_-]dev|serve(?:[:_-].+)?|develop(?:[:_-].+)?)$/
// Match whole task components, including namespaced and configured targets.
const BUILD_SCRIPT_RE = /(?:^|[:._-])(?:build|compile|bundle)(?:$|[:._-])/
const TYPECHECK_SCRIPT_RE =
  /(?:^|[:._-])(?:(?:types?|ts)[:._-]?check|check[:._-]?(?:types?|ts)|tsc|tsgo)(?:$|[:._-])/
const LINT_SCRIPT_RE = /(?:^|[:._-])(?:lint|eslint|oxlint|stylelint|biome)(?:$|[:._-])/
const LINK_SCRIPT_RE = /(?:^|[:._-])link(?:$|[:._-])/

/** Classify a package script or task target name into a guarded category. */
export function classifyScriptName(
  rawName: string,
  opts: { allowBareCheck?: boolean } = {}
): DiskHeavyCategory | null {
  const name = rawName.trim().toLowerCase()
  if (!name) return null
  if (TYPECHECK_SCRIPT_RE.test(name)) return "typecheck"
  if (LINT_SCRIPT_RE.test(name)) return "lint"
  if (opts.allowBareCheck && name === "check") return "lint"
  if (BUILD_SCRIPT_RE.test(name)) return "build"
  if (LINK_SCRIPT_RE.test(name)) return "link"
  if (DEV_SCRIPT_RE.test(name)) return "dev"
  return null
}

function stripRedirections(tokens: string[]): string[] {
  const kept: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const match = REDIRECT_TOKEN_RE.exec(tokens[i]!)
    if (!match) kept.push(tokens[i]!)
    else if (!match[3]) i++
  }
  return kept
}

function commandTokens(segment: string): string[] {
  // Strip closing shell groups before tokenizing so quoted interpreter code
  // keeps its trailing parentheses and braces.
  const cleaned = stripRedirections(tokenizeShellSegment(segment.trimEnd().replace(/[)}]+$/, "")))
  while (cleaned.length > 0 && SHELL_KEYWORDS.has(cleaned[0]!)) cleaned.shift()
  if (cleaned.length > 0) {
    cleaned[0] = cleaned[0]!.replace(/^[({]+/, "")
    if (!cleaned[0]) cleaned.shift()
  }
  return cleaned
}

function isHelpOrVersionQuery(args: string[], allowShortV: boolean): boolean {
  const beforeDash = args.includes("--") ? args.slice(0, args.indexOf("--")) : args
  if (beforeDash.some((a) => a === "--help" || a === "-h" || a === "--version" || a === "-V")) {
    return true
  }
  return allowShortV && beforeDash.length === 1 && beforeDash[0] === "-v"
}

function skipOptions(tokens: string[], start: number, valueFlags?: ReadonlySet<string>): number {
  let index = start
  while (index < tokens.length) {
    const token = tokens[index]!
    if (token === "--") return index + 1
    if (!token.startsWith("-") || token === "-") break
    index++
    if (!token.includes("=") && valueFlags?.has(token) && index < tokens.length) index++
  }
  return index
}

function shellCommandFlagBody(tokens: string[], start: number): string | null {
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token === "--") break
    if (/^[-+]o$/.test(token)) {
      i++
      continue
    }
    if (/^--?command$/i.test(token) || /^-[^-]*c/.test(token)) return tokens[i + 1] ?? null
    if (token.startsWith("--command=")) return token.slice("--command=".length) || null
    if (!token.startsWith("-")) break
  }
  return null
}

function extractCallOptionBody(tokens: string[], start: number): string | null {
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token === "--") break
    if (token === "-c" || token === "--call") return tokens[i + 1] ?? null
    if (token.startsWith("--call=")) return token.slice("--call=".length) || null
    if (!token.startsWith("-")) break
  }
  return null
}

function normalizePackageBinary(spec: string): string {
  const withoutVersion = spec.trim().replace(/([^/])@[^/]+$/, "$1")
  const mapped = PACKAGE_TO_BINARY[withoutVersion.toLowerCase()]
  if (mapped) return mapped
  const base = basename(withoutVersion).replace(/\.(?:[cm]?js|ts|cmd|ps1|exe)$/i, "")
  return base.toLowerCase()
}

function nodeModulesBinaryName(scriptPath: string): string | null {
  const normalized = scriptPath.replaceAll("\\", "/")
  if (!normalized.includes("node_modules/")) return null
  const binMatch = normalized.match(/node_modules\/\.bin\/([^/]+)$/)
  if (binMatch?.[1]) return normalizePackageBinary(binMatch[1])
  if (normalized.includes("node_modules/@biomejs/biome/")) return "biome"
  if (normalized.includes("node_modules/typescript/")) return "tsc"
  if (normalized.includes("node_modules/@typescript/native-preview/")) return "tsgo"
  return normalizePackageBinary(normalized)
}

function extractEnvSplitString(tokens: string[], start: number): string | null {
  for (let i = start; i < tokens.length && tokens[i]!.startsWith("-"); i++) {
    const opt = tokens[i]!
    if (opt === "-S" || opt === "--split-string") return tokens[i + 1] ?? ""
    if (opt.startsWith("--split-string=")) return opt.slice("--split-string=".length)
  }
  return null
}

function isCommandLookup(tokens: string[], start: number): boolean {
  const flags = tokens.slice(start, skipOptions(tokens, start))
  return flags.some((f) => /^-[p]*[vV]/.test(f))
}

type WrapperResult = { nextIndex: number; nestedBody?: string; abort?: boolean }

function unwrapWrapperArgs(tokens: string[], index: number, execName: string): WrapperResult {
  let next = skipOptions(tokens, index + 1, WRAPPER_VALUE_FLAGS[execName])
  if (
    execName === "xcrun" &&
    tokens.slice(index + 1, next).some((arg) => /^--?(?:f|find)$/.test(arg))
  ) {
    return { nextIndex: next, abort: true }
  }
  if (execName === "cross-env-shell") {
    while (tokens[next] && SHELL_ASSIGNMENT_RE.test(tokens[next]!)) next++
    return { nextIndex: next, nestedBody: tokens.slice(next).join(" ") }
  }
  if (execName === "timeout" || execName === "gtimeout") next++
  if (execName === "dotenvx" && tokens[next] === "run") {
    next = skipOptions(tokens, next + 1, WRAPPER_VALUE_FLAGS.dotenvx)
  }
  return { nextIndex: next }
}

function unwrapSingleWrapper(
  tokens: string[],
  index: number,
  execName: string
): WrapperResult | null {
  if (!SIMPLE_WRAPPERS.has(execName)) return null
  if (execName === "command" && isCommandLookup(tokens, index + 1)) {
    return { nextIndex: tokens.length, abort: true }
  }
  if (execName === "env") {
    const splitBody = extractEnvSplitString(tokens, index + 1)
    if (splitBody !== null) return { nextIndex: tokens.length, nestedBody: splitBody }
  }
  return unwrapWrapperArgs(tokens, index, execName)
}

function unwrapLeadingPrefixes(
  tokens: string[]
): { remaining: string[]; nestedBody?: string } | null {
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]!
    if (SHELL_KEYWORDS.has(token) || SHELL_ASSIGNMENT_RE.test(token)) {
      index++
      continue
    }
    const execName = basename(token).toLowerCase()
    const unwrapped = unwrapSingleWrapper(tokens, index, execName)
    if (!unwrapped) break
    if (unwrapped.abort) return null
    if (unwrapped.nestedBody !== undefined) {
      return { remaining: [], nestedBody: unwrapped.nestedBody }
    }
    index = unwrapped.nextIndex
  }
  return { remaining: tokens.slice(index) }
}

function classifyWranglerArgs(args: string[], posIdx: number): DiskHeavyCategory | null {
  const first = args[posIdx]?.toLowerCase()
  if (first === "dev") return "dev"
  if (first === "pages") return args[posIdx + 1]?.toLowerCase() === "dev" ? "dev" : null
  if (first === "deploy" || first === "build") return "build"
  return null
}

// Carry the category filter through nested shells and multi-target runners so
// an unrelated first task cannot hide a later match.
interface CommandSearch {
  depth: number
  accepts(category: DiskHeavyCategory): boolean
}

function nested(search: CommandSearch): CommandSearch {
  return { ...search, depth: search.depth + 1 }
}

function classifyGradleArgs(
  args: string[],
  _posIdx: number,
  search: CommandSearch
): DiskHeavyCategory | null {
  for (let i = 0; i < args.length; i++) {
    i = skipOptions(args, i, PM_VALUE_FLAGS.gradle)
    const task = args[i]?.split(":").at(-1) ?? ""
    if (search.accepts("build") && /^(?:build|assemble|compile|bundle|package)/i.test(task))
      return "build"
    if (search.accepts("lint") && /^(?:lint|check$)/i.test(task)) return "lint"
    if (search.accepts("link") && /^link/i.test(task)) return "link"
  }
  return null
}

function classifyXcodeBuild(args: string[]): DiskHeavyCategory | null {
  if (args.some((a) => /^-(?:list|version|help|show\w+|dry-run|checkFirstLaunchStatus)$/.test(a)))
    return null
  if (args.some((a) => /^(?:build|archive|analyze|test|install)(?:-|$)/.test(a))) return "build"
  return args.includes("clean") ? null : "build"
}

const TOOL_CLASSIFIERS: Readonly<
  Record<
    string,
    (args: string[], posIdx: number, search: CommandSearch) => DiskHeavyCategory | null
  >
> = {
  vite: (args, posIdx) => (args[posIdx]?.toLowerCase() === "build" ? "build" : "dev"),
  parcel: (args, posIdx) => (args[posIdx]?.toLowerCase() === "build" ? "build" : "dev"),
  rspack: (args, posIdx) => {
    const first = args[posIdx]?.toLowerCase()
    return first === "serve" || first === "dev" ? "dev" : "build"
  },
  wrangler: classifyWranglerArgs,
  gradle: classifyGradleArgs,
  gradlew: classifyGradleArgs,
  xcodebuild: classifyXcodeBuild,
  cmake: (args) => (args.includes("--build") ? "build" : null),
  swiftc: (args) => (args.includes("-typecheck") ? "typecheck" : "build"),
  swift: (args, posIdx) =>
    args.includes("--show-bin-path")
      ? null
      : (SUBCOMMAND_TOOL_RULES.swift?.[args[posIdx] ?? ""] ?? null),
}

function classifyToolArgs(
  cmd: string,
  args: string[],
  search: CommandSearch
): DiskHeavyCategory | null {
  const start = cmd === "cargo" && args[0]?.startsWith("+") ? 1 : 0
  const idx = skipOptions(args, start, PM_VALUE_FLAGS[cmd])
  const classifier = TOOL_CLASSIFIERS[cmd]
  if (classifier) return classifier(args, idx, search)
  return SUBCOMMAND_TOOL_RULES[cmd]?.[args[idx]?.toLowerCase() ?? ""] ?? null
}

function classifyDirectTool(
  cmd: string,
  args: string[],
  search: CommandSearch
): DiskHeavyCategory | null {
  if (isHelpOrVersionQuery(args, true)) return null
  if (ALWAYS_TYPECHECK_TOOLS.has(cmd)) return "typecheck"
  if (ALWAYS_LINT_TOOLS.has(cmd)) return "lint"
  if (LINK_TOOLS.has(cmd)) return "link"
  if (ALWAYS_BUILD_TOOLS.has(cmd)) return "build"
  if (ALWAYS_DEV_TOOLS.has(cmd)) return "dev"

  return classifyToolArgs(cmd, args, search)
}

function classifyTurboArgs(args: string[], search: CommandSearch): DiskHeavyCategory | null {
  if (isHelpOrVersionQuery(args, true)) return null
  let idx = skipOptions(args, 0, PM_VALUE_FLAGS.turbo)
  if (args[idx]?.toLowerCase() === "run") {
    idx = skipOptions(args, idx + 1, PM_VALUE_FLAGS.turbo)
  }
  while (idx < args.length) {
    const token = args[idx]!
    if (token === "--") break
    if (token.startsWith("-")) {
      idx = skipOptions(args, idx, PM_VALUE_FLAGS.turbo)
      continue
    }
    const taskPart = token.includes("#") ? token.slice(token.lastIndexOf("#") + 1) : token
    const category = classifyScriptName(taskPart, { allowBareCheck: true })
    if (category && search.accepts(category)) return category
    idx++
  }
  return null
}

function classifyNxTargetList(rawTargets: string, search: CommandSearch): DiskHeavyCategory | null {
  for (const part of rawTargets.split(",")) {
    const target = part.includes(":") ? part.split(":")[1]! : part
    const category = classifyScriptName(target, { allowBareCheck: true })
    if (category && search.accepts(category)) return category
  }
  return null
}

function extractNxTargetFlag(args: string[], start: number): string | null {
  for (let i = start; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "-t" || arg === "--target" || arg === "--targets") return args[i + 1] ?? ""
    const eqMatch = arg.match(/^--targets?=(.+)$/)
    if (eqMatch?.[1]) return eqMatch[1]
  }
  return null
}

function classifyNxSubcommand(
  sub: string,
  args: string[],
  idx: number,
  search: CommandSearch
): DiskHeavyCategory | null {
  if (sub === "run") {
    return classifyNxTargetList(args[skipOptions(args, idx + 1, PM_VALUE_FLAGS.nx)] ?? "", search)
  }
  if (sub.startsWith("affected:"))
    return classifyNxTargetList(sub.slice("affected:".length), search)
  if (sub === "run-many" || sub === "affected") {
    const rawTargets = extractNxTargetFlag(args, idx + 1)
    return rawTargets ? classifyNxTargetList(rawTargets, search) : null
  }
  return classifyScriptName(sub, { allowBareCheck: true })
}

function classifyNxArgs(args: string[], search: CommandSearch): DiskHeavyCategory | null {
  if (isHelpOrVersionQuery(args, true)) return null
  const idx = skipOptions(args, 0, PM_VALUE_FLAGS.nx)
  const sub = args[idx]?.toLowerCase()
  return sub ? classifyNxSubcommand(sub, args, idx, search) : null
}

function classifyLernaArgs(args: string[]): DiskHeavyCategory | null {
  if (isHelpOrVersionQuery(args, true)) return null
  const idx = skipOptions(args, 0, PM_VALUE_FLAGS.lerna)
  if (args[idx]?.toLowerCase() !== "run") return null
  const script = args[skipOptions(args, idx + 1, PM_VALUE_FLAGS.lerna)] ?? ""
  return classifyScriptName(script, { allowBareCheck: true })
}

function classifyMoonArgs(args: string[], search: CommandSearch): DiskHeavyCategory | null {
  if (isHelpOrVersionQuery(args, true)) return null
  const idx = skipOptions(args, 0, PM_VALUE_FLAGS.moon)
  const sub = args[idx]?.toLowerCase() ?? ""
  if (sub === "check") return "lint"
  if (sub !== "run") return null
  return classifyNxTargetList(args[skipOptions(args, idx + 1, PM_VALUE_FLAGS.moon)] ?? "", search)
}

function classifyTaskRunnerArgs(
  cmd: "make" | "just" | "task",
  args: string[],
  search: CommandSearch
): DiskHeavyCategory | null {
  if (isHelpOrVersionQuery(args, true)) return null
  let idx = skipOptions(args, 0, PM_VALUE_FLAGS[cmd])
  while (idx < args.length) {
    const token = args[idx]!
    if (token.startsWith("-") || SHELL_ASSIGNMENT_RE.test(token)) {
      idx = token.startsWith("-") ? skipOptions(args, idx, PM_VALUE_FLAGS[cmd]) : idx + 1
      continue
    }
    const category = classifyScriptName(token)
    if (category && search.accepts(category)) return category
    idx++
  }
  return null
}

const ORCHESTRATOR_CLASSIFIERS: Readonly<
  Record<string, (args: string[], search: CommandSearch) => DiskHeavyCategory | null>
> = {
  turbo: classifyTurboArgs,
  nx: classifyNxArgs,
  lerna: classifyLernaArgs,
  moon: classifyMoonArgs,
  make: (args, search) => classifyTaskRunnerArgs("make", args, search),
  just: (args, search) => classifyTaskRunnerArgs("just", args, search),
  task: (args, search) => classifyTaskRunnerArgs("task", args, search),
}

function classifyOrchestrator(
  cmd: string,
  args: string[],
  search: CommandSearch
): DiskHeavyCategory | null {
  const classifier = ORCHESTRATOR_CLASSIFIERS[cmd]
  return classifier ? classifier(args, search) : null
}

function classifyRunnerTokens(
  tokens: string[],
  valueFlags: ReadonlySet<string>,
  search: CommandSearch
): MatchedDiskHeavyCommand | null {
  if (isHelpOrVersionQuery(tokens, true)) return null
  const callBody = extractCallOptionBody(tokens, 0)
  if (callBody) return searchCommand(callBody, nested(search))

  const targetIdx = skipOptions(tokens, 0, valueFlags)
  const rawTarget = tokens[targetIdx]
  if (!rawTarget) return null
  const tool = normalizePackageBinary(rawTarget)
  const rest = tokens.slice(targetIdx + 1)
  return classifyCommandTokens([tool, ...rest], nested(search))
}

function classifyYarnTokens(args: string[], search: CommandSearch): MatchedDiskHeavyCommand | null {
  if (isHelpOrVersionQuery(args, true)) return null
  let idx = skipOptions(args, 0, PM_VALUE_FLAGS.yarn)
  const first = args[idx]?.toLowerCase() ?? ""
  if (first === "workspace") {
    idx += 2
  } else if (first === "workspaces") {
    idx++
    if (args[idx]?.toLowerCase() === "foreach") {
      idx = skipOptions(args, idx + 1, PM_VALUE_FLAGS.foreach)
    }
  }
  return classifyPmSubcommand("yarn", args.slice(idx), search)
}

function classifyScriptPath(script: string, args: string[]): MatchedDiskHeavyCommand | null {
  if (isHelpOrVersionQuery(args, true)) return null
  const name = basename(script)
  if (!/\.(?:[cm]?[jt]sx?|sh|bash|zsh|py)$/i.test(name)) return null
  const category = classifyScriptName(name.slice(0, name.lastIndexOf(".")))
  return category ? { category, invocation: script } : null
}

function classifyNodeTokens(args: string[], search: CommandSearch): MatchedDiskHeavyCommand | null {
  if (isHelpOrVersionQuery(args, true)) return null
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--run" && args[i + 1]) {
      const category = classifyScriptName(args[i + 1]!, { allowBareCheck: true })
      if (category) return { category, invocation: `node --run ${args[i + 1]}` }
    }
    if (arg.startsWith("--run=")) {
      const script = arg.slice("--run=".length)
      const category = classifyScriptName(script, { allowBareCheck: true })
      if (category) return { category, invocation: `node --run=${script}` }
    }
  }
  const scriptIdx = skipOptions(args, 0, PM_VALUE_FLAGS.node)
  const scriptPath = args[scriptIdx]
  if (!scriptPath) return null
  const tool = nodeModulesBinaryName(scriptPath)
  if (!tool) return classifyScriptPath(scriptPath, args.slice(scriptIdx + 1))
  return classifyCommandTokens([tool, ...args.slice(scriptIdx + 1)], nested(search))
}

const DENO_SUBCOMMANDS: Readonly<Record<string, DiskHeavyCategory>> = {
  lint: "lint",
  check: "typecheck",
  compile: "build",
  bundle: "build",
}

function classifyDenoTokens(args: string[]): MatchedDiskHeavyCommand | null {
  if (isHelpOrVersionQuery(args, true)) return null
  const idx = skipOptions(args, 0)
  const sub = args[idx]?.toLowerCase() ?? ""
  const directCategory = DENO_SUBCOMMANDS[sub]
  if (directCategory) return { category: directCategory, invocation: `deno ${sub}` }
  if (sub !== "task") return null
  const taskName = args[skipOptions(args, idx + 1)] ?? ""
  const category = classifyScriptName(taskName, { allowBareCheck: true })
  return category ? { category, invocation: `deno task ${taskName}` } : null
}

function classifyPmRunTarget(
  pm: string,
  target: string,
  rest: string[],
  search: CommandSearch
): MatchedDiskHeavyCommand | null {
  if (isHelpOrVersionQuery(rest, false)) return null
  const nodeModTool = nodeModulesBinaryName(target)
  if (nodeModTool) return classifyCommandTokens([nodeModTool, ...rest], nested(search))

  if (target.includes("/")) return classifyScriptPath(target, rest)
  const scriptCategory = classifyScriptName(target, { allowBareCheck: true })
  if (scriptCategory) return { category: scriptCategory, invocation: `${pm} ${target}` }

  const toolCategory =
    classifyOrchestrator(basename(target).toLowerCase(), rest, search) ??
    classifyDirectTool(basename(target).toLowerCase(), rest, search)
  return toolCategory ? { category: toolCategory, invocation: `${pm} ${target}` } : null
}

function isPmRunSubcommand(pm: "pnpm" | "npm" | "yarn" | "bun", subLower: string): boolean {
  return (
    subLower === "run" ||
    subLower === "run-script" ||
    (pm === "npm" && (subLower === "rum" || subLower === "urn"))
  )
}

function isPmExecSubcommand(pm: "pnpm" | "npm" | "yarn" | "bun", subLower: string): boolean {
  return (
    subLower === "exec" ||
    subLower === "dlx" ||
    ((pm === "bun" || pm === "npm") && subLower === "x")
  )
}

function pmCommandIndex(pm: string, args: string[]): number {
  const idx = skipOptions(args, 0, PM_VALUE_FLAGS[pm])
  if (pm === "pnpm" && (args[idx] === "recursive" || args[idx] === "r")) {
    return skipOptions(args, idx + 1, PM_VALUE_FLAGS.pnpm)
  }
  return idx
}

function classifyPmSubcommand(
  pm: "pnpm" | "npm" | "yarn" | "bun",
  args: string[],
  search: CommandSearch
): MatchedDiskHeavyCommand | null {
  if (isHelpOrVersionQuery(args, true)) return null
  const idx = pmCommandIndex(pm, args)
  const sub = args[idx]
  if (!sub) return null
  const subLower = sub.toLowerCase()
  const afterSub = args.slice(idx + 1)

  if (isPmRunSubcommand(pm, subLower)) {
    const scriptIdx = skipOptions(afterSub, 0, PM_VALUE_FLAGS[pm])
    const script = afterSub[scriptIdx]
    return script ? classifyPmRunTarget(pm, script, afterSub.slice(scriptIdx + 1), search) : null
  }
  if (isPmExecSubcommand(pm, subLower)) {
    return classifyRunnerTokens(afterSub, PM_VALUE_FLAGS[pm]!, search)
  }
  if (pm === "npm") {
    return subLower === "link" || subLower === "ln"
      ? { category: "link", invocation: `npm ${sub}` }
      : null
  }
  return classifyPmRunTarget(pm, sub, afterSub, search)
}

type SpecialCommandClassifier = (
  args: string[],
  search: CommandSearch
) => MatchedDiskHeavyCommand | null

const SPECIAL_COMMAND_CLASSIFIERS: Readonly<Record<string, SpecialCommandClassifier>> = {
  eval: (args, search) => searchCommand(args.join(" "), nested(search)),
  pnpm: (args, search) => classifyPmSubcommand("pnpm", args, search),
  npm: (args, search) => classifyPmSubcommand("npm", args, search),
  bun: (args, search) => classifyPmSubcommand("bun", args, search),
  yarn: (args, search) => classifyYarnTokens(args, search),
  npx: (args, search) => classifyRunnerTokens(args, PM_VALUE_FLAGS.npx!, search),
  pnpx: (args, search) => classifyRunnerTokens(args, PM_VALUE_FLAGS.pnpx!, search),
  bunx: (args, search) => classifyRunnerTokens(args, PM_VALUE_FLAGS.bunx!, search),
  node: (args, search) => classifyNodeTokens(args, search),
  tsx: classifyNodeTokens,
  "ts-node": classifyNodeTokens,
  python: classifyNodeTokens,
  python3: classifyNodeTokens,
  deno: (args) => classifyDenoTokens(args),
}

function classifyDirectOrOrchestrator(
  cmd: string,
  remaining: string[],
  search: CommandSearch
): MatchedDiskHeavyCommand | null {
  const args = remaining.slice(1)
  const orchestrator = classifyOrchestrator(cmd, args, search)
  if (orchestrator) return { category: orchestrator, invocation: remaining.slice(0, 3).join(" ") }
  const direct = classifyDirectTool(cmd, args, search)
  return direct
    ? { category: direct, invocation: remaining.slice(0, 2).join(" ") }
    : classifyScriptPath(remaining[0]!, args)
}

function inspectInlineCode(code: string, search: CommandSearch): MatchedDiskHeavyCommand | null {
  for (const child of extractInlineShellCommands(code)) {
    const hit = searchCommand(child, nested(search))
    if (hit) return hit
  }
  return null
}

function inspectInterpreter(cmd: string, remaining: string[], search: CommandSearch) {
  if (SHELL_EXECUTABLES.has(cmd)) {
    const body = shellCommandFlagBody(remaining, 1)
    if (body) return searchCommand(body, nested(search))
    const scriptIdx = skipOptions(remaining, 1)
    return classifyScriptPath(remaining[scriptIdx] ?? "", remaining.slice(scriptIdx + 1))
  }
  const flags = cmd.startsWith("python") ? ["-c"] : ["-e", "--eval", "-p", "--print"]
  const index = remaining.findIndex((token) => flags.includes(token))
  if (index > 0) return inspectInlineCode(remaining[index + 1] ?? "", search)
  const literal = remaining.find((token) => token.startsWith("--eval="))
  return literal ? inspectInlineCode(literal.slice(7), search) : null
}

function classifyCommandTokens(
  tokens: string[],
  search: CommandSearch
): MatchedDiskHeavyCommand | null {
  if (search.depth > MAX_RECURSION_DEPTH || tokens.length === 0) return null

  const unwrapped = unwrapLeadingPrefixes(tokens)
  if (!unwrapped) return null
  if (unwrapped.nestedBody !== undefined) {
    return searchCommand(unwrapped.nestedBody, nested(search))
  }

  const remaining = unwrapped.remaining
  if (remaining.length === 0) return null

  const cmd = basename(remaining[0]!)
    .toLowerCase()
    .replace(/\.(?:cmd|exe|ps1)$/, "")
    .replace(/^(pnpm|yarn|npm|bun)@.+$/, "$1")
  if (SHELL_EXECUTABLES.has(cmd) || INLINE_RUNTIMES.has(cmd)) {
    const match = inspectInterpreter(cmd, remaining, search)
    if (match) return match
  }
  const special = SPECIAL_COMMAND_CLASSIFIERS[cmd]
  if (special) return special(remaining.slice(1), search)

  return classifyDirectOrOrchestrator(cmd, remaining, search)
}

function heredocFeeds(header: string, executables: Set<string>): boolean {
  return splitShellSegments(header).some((segment) => {
    const tokens = commandTokens(normalizeCommand(segment))
    const unwrapped = unwrapLeadingPrefixes(tokens)
    const first = unwrapped?.remaining[0]
    return first !== undefined && executables.has(basename(first).toLowerCase())
  })
}

function inspectHeredoc(
  heredoc: ShellHeredoc,
  search: CommandSearch
): MatchedDiskHeavyCommand | null {
  if (heredocFeeds(heredoc.header, SHELL_EXECUTABLES)) {
    return searchCommand(heredoc.body, nested(search))
  }
  if (heredocFeeds(heredoc.header, INLINE_RUNTIMES)) {
    const inline = inspectInlineCode(heredoc.body, search)
    if (inline) return inline
  }
  if (heredoc.quoted) return null
  for (const match of heredoc.body.matchAll(HEREDOC_SUBCOMMAND_RE)) {
    const body = match[1] ?? match[2] ?? ""
    if (!body.trim()) continue
    const hit = searchCommand(body, nested(search))
    if (hit) return hit
  }
  return null
}

/**
 * Inspect a shell command string and return the first matched dev/build/link/typecheck/lint
 * invocation (including common equivalents and wrapper/subshell forms), or null.
 */
export function findDiskHeavyCommand(
  command: string,
  depth = 0,
  accepts: CommandSearch["accepts"] = () => true
): MatchedDiskHeavyCommand | null {
  return searchCommand(command, { depth, accepts })
}

function searchCommand(command: string, search: CommandSearch): MatchedDiskHeavyCommand | null {
  if (search.depth > MAX_RECURSION_DEPTH || !command.trim()) return null

  const parsed = splitHeredocBodies(command)
  for (const heredoc of parsed.heredocs) {
    const hit = inspectHeredoc(heredoc, search)
    if (hit) return hit
  }

  const normalized = normalizeCommand(parsed.command).normalize("NFKC")
  for (const sub of extractExecutableSubcommands(normalized)) {
    const hit = searchCommand(sub, nested(search))
    if (hit) return hit
  }

  for (const segment of splitShellSegments(normalized)) {
    const collapsed = segment.replace(PATH_PREFIX_SUB_RE, "/sub")
    const tokens = commandTokens(collapsed)
    const hit = classifyCommandTokens(tokens, search)
    if (hit && search.accepts(hit.category)) return hit
  }
  return null
}

async function buildDenyMessage(
  match: MatchedDiskHeavyCommand | null,
  freeBytes: number,
  review: string[]
): Promise<string> {
  const { formatActionPlan } = await import("../src/action-plan.ts")
  return [
    match
      ? `**Low disk space: \`${match.invocation}\` (${match.category}) blocked.**`
      : "**Low disk space. Swiz cannot verify that this launch is lightweight.**",
    `Available free disk space is ${formatFreeSpace(freeBytes)}, which is below the ${MIN_FREE_DISK_LABEL} minimum required to run dev, build, link, typecheck, or lint commands safely.`,
    formatActionPlan([
      "Check available disk space (`df -h`) and size cleanup candidates on the affected filesystem (`du -sh PATH`).",
      ...review,
      "Review generated `.next`, `dist`, and `.turbo/cache` directories and the npm cache at `~/.npm/_npx`. For pnpm or Bun caches, use `pnpm store prune` or `bun pm cache rm` as appropriate.",
      ...(process.platform === "darwin"
        ? [
            "Check macOS cache sizes at `~/Library/Caches/lima`, `~/Library/Caches/Google/Chrome`, `~/Library/Caches/Homebrew`, `~/Library/Caches/bun`, and `~/Library/Application Support/Slack/Cache`. If Mole is installed, preview cleanup with `mo clean --dry-run`.",
          ]
        : []),
      `Free up space on the affected filesystem until ${MIN_FREE_DISK_SPACE} is available, or ask the user to review cleanup candidates.`,
      match
        ? `Re-run \`${match.invocation}\` once at least ${MIN_FREE_DISK_SPACE} is free.`
        : `Retry the command once at least ${MIN_FREE_DISK_SPACE} is free.`,
    ]),
  ].join("\n\n")
}

async function worktreeInspection(dir: string, concise: boolean): Promise<string[]> {
  const { worktreeReliefTargets } = await import("../src/utils/worktree-disk-relief.ts")
  const paths = (await worktreeReliefTargets(dir))
    .filter((path) => !/[\r\n`]/.test(path))
    .slice(0, concise ? 1 : 4)
  if (!paths.length) return []
  if (concise && paths[0]!.length > 140)
    return ["Review ignored worktree caches with `git worktree list` and `du -sh PATH`."]
  const inspection = `du -sh ${paths.map(quotePosixShellArg).join(" ")}`
  if (concise)
    return [
      `Measure an ignored worktree output with \`${inspection}\`. Check for active jobs before cleanup.`,
    ]
  return [
    `Measure ignored worktree outputs with \`${inspection}\`. Check for active jobs before considering cleanup.`,
  ]
}

/** Classify the command only on a failed preflight. Unknown launches must also stop. */
async function diskShortageMessage(
  { command, free: freeBytes, dir }: NonNullable<ResourceShortage["disk"]>,
  concise: boolean
): Promise<string> {
  if (freeBytes === null) {
    return `Swiz could not verify the ${MIN_FREE_DISK_LABEL} disk minimum. Check the target volume with \`df -h\` before retrying.`
  }
  const match = command ? findDiskHeavyCommand(command) : null
  const review: string[] = await worktreeInspection(dir, concise).catch(() => [])
  if (process.platform === "darwin") {
    review.unshift(
      "Check swap with `sysctl vm.swapusage`. macOS reclaims it as memory pressure falls."
    )
  }
  if (EMPTY_TRASH_ADVICE) review.push(EMPTY_TRASH_ADVICE)
  if (concise) {
    const target = match?.category ?? "command"
    return [
      `Low disk space. Blocked ${target} with ${formatFreeSpace(freeBytes)} free. The minimum is ${MIN_FREE_DISK_LABEL}.`,
      "Check the volume with `df -h`, free space and retry.",
      ...review,
    ].join("\n")
  }
  return await buildDenyMessage(match, freeBytes, review)
}

/** The same policy runs before transport and when the hook runs in the daemon. */
export async function evaluateLowDiskSpace(
  input: ToolHookInput,
  readFreeBytes: FreeDiskBytesReader = getFreeDiskBytes,
  options: Omit<ResourceProbes, "disk"> = {}
): Promise<SwizHookOutput> {
  const shortage = await checkLaunchResources(shellExecutions(input), resolveSpawnCwd(input.cwd), {
    ...options,
    disk: readFreeBytes,
  })
  return shortage ? await formatResourceDenial(input, shortage) : {}
}

/** Format the actual blocking sample, including when the shell measured it. */
export async function formatResourceDenial(
  input: ToolHookInput,
  shortage: ResourceShortage
): Promise<SwizHookOutput> {
  const { preToolUseDeny } = await import("../src/SwizHook.ts")
  const reasons: string[] = []
  if (shortage.memory) reasons.push(memoryShortageMessage(shortage.memory.available))
  if (shortage.disk) {
    const { detectCurrentAgentFromHookPayload } = await import("../src/agent-paths.ts")
    const concise = detectCurrentAgentFromHookPayload(input)?.id === "codex"
    reasons.push(await diskShortageMessage(shortage.disk, concise))
  }
  return preToolUseDeny(reasons.join("\n"))
}

const pretooluseLowDiskSpace: SwizToolHook = {
  name: "pretooluse-low-disk-space",
  event: "preToolUse",
  matcher: "Bash|exec|functions.exec",
  timeout: 5,

  async run(input, context) {
    const readings: ResourceReadings = { disk: [], memory: [] }
    const result = await evaluateLowDiskSpace(input, getFreeDiskBytes, {
      signal: context?.signal,
      readings,
    })
    // A fresh sample in the daemon can block after the transport preflight passed.
    const specific = "hookSpecificOutput" in result ? result.hookSpecificOutput : undefined
    if (specific?.permissionDecision === "deny") {
      const { recordDiskDecision } = await import("../src/dispatch/disk-decision.ts")
      await recordDiskDecision("resourceHook", "deny", input, readings)
      const { withDiskRelief } = await import("../src/utils/disk-relief.ts")
      return await withDiskRelief(result, readings, input.cwd)
    }
    return result
  },
}

export default pretooluseLowDiskSpace

// ─── Standalone execution (file-based dispatch / manual testing) ────────────
if (import.meta.main) {
  const { runSwizHookAsMain } = await import("../src/SwizHook.ts")
  await runSwizHookAsMain(pretooluseLowDiskSpace)
}
