import { basename, resolve } from "node:path"
import { getDaemonPort } from "../commands/daemon/daemon-admin.ts"
import { isHookDetailId } from "../dispatch/dispatch-id.ts"
import {
  isReadOnlyInspectionCommand,
  splitShellSegments,
  tokenizeShellSegment,
} from "./shell-patterns.ts"

// When disk space or RAM is low we need positive evidence of a lightweight operation.
// In particular, an arbitrary package script, interpreter, Git hook or custom
// executable can start a build without any recognizable task names in its argv.
const INSPECTION = new Set([
  "df",
  "du",
  "pwd",
  "date",
  "whoami",
  "id",
  "uname",
  "uptime",
  "free",
  "vm_stat",
  "stat",
  "file",
  "readlink",
  "realpath",
  "which",
  "type",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "[",
  "wc",
  "cut",
  "uniq",
  "tr",
  "ps",
  "pgrep",
  "lsof",
  // A blocked agent needs a way to wait while cleanup or another process finishes.
  "sleep",
])
const CLEANUP = new Set(["trash", "rmdir", "unlink", "rm"])
const EMPTY_TRASH_SCRIPT = 'tell application "Finder" to empty trash'
export const EMPTY_TRASH_ADVICE =
  process.platform === "darwin"
    ? `Emptying Trash permanently deletes everything in it. Review the contents and get the user's explicit approval before running \`osascript -e '${EMPTY_TRASH_SCRIPT}'\`.`
    : null

function isCleanup(bin: string, tokens: string[]): boolean {
  if (CLEANUP.has(bin)) return true
  // osascript accepts multiple -e programs. Only exempt this single Finder action.
  return (
    (tokens[0] === "osascript" || tokens[0] === "/usr/bin/osascript") &&
    tokens.length === 3 &&
    tokens[1] === "-e" &&
    tokens[2] === EMPTY_TRASH_SCRIPT
  )
}

const PACKAGE_CACHE_VERBS = [
  "pnpm store prune",
  "pnpm cache delete",
  "pnpm cache prune",
  "npm cache verify",
  "npm cache clean",
  "bun pm cache rm",
  "yarn cache clean",
]

/** Global caches do not manage the dependencies of the project in the cwd. */
export function isPackageCacheMaintenance(tokens: string[]): boolean {
  return PACKAGE_CACHE_VERBS.some((prefix) =>
    prefix.split(" ").every((word, i) => tokens[i] === word)
  )
}

const RECOVERY_VERBS = [
  ...PACKAGE_CACHE_VERBS,
  "mo clean",
  "brew cleanup",
  "cargo clean",
  "go clean",
  "pip cache purge",
  "pip3 cache purge",
  "uv cache clean",
  "uv cache prune",
  "docker system df",
  "docker system prune",
  "docker image prune",
  "docker builder prune",
  "docker buildx prune",
  "docker container prune",
  "docker volume prune",
  "podman system prune",
  "xcrun simctl delete unavailable",
  "tmutil listlocalsnapshots",
  "tmutil thinlocalsnapshots",
  "diskutil info",
  "git worktree prune",
]
const QUERY_TOOLS = new Set([
  "bun",
  "node",
  "pnpm",
  "npm",
  "yarn",
  "tsc",
  "eslint",
  "biome",
  "git",
  "swiz",
])
const CHECK_ONLY = new Set(["-v", "-V", "--version", "-h", "--help"])
const MEMORY_QUERIES = new Map([
  ["sysctl", "vm.swapusage"],
  ["memory_pressure", "-Q"],
])

function isSwizInspection(tokens: string[]): boolean {
  if (tokens[1] === "settings" && tokens[2] === "show") {
    return tokens.slice(3).every((arg) => ["--project", "--global", "--json"].includes(arg))
  }
  // The relief preview and cleanup matter most while other commands are blocked.
  if (["doctor disk", "doctor disk --fix"].includes(tokens.slice(1).join(" "))) return true
  return (
    tokens.length === 4 &&
    tokens[1] === "hooks" &&
    tokens[2] === "--details" &&
    isHookDetailId(tokens[3])
  )
}

function isRecoveryVerb(bin: string, tokens: string[]): boolean {
  if (bin === "swiz" && isSwizInspection(tokens)) return true
  if (bin === "command") return ["-v", "-V"].includes(tokens[1] ?? "")
  if (tokens.length === 2 && MEMORY_QUERIES.get(bin) === tokens[1]) return true
  if (tokens.length === 2 && QUERY_TOOLS.has(bin) && CHECK_ONLY.has(tokens[1]!)) return true
  return RECOVERY_VERBS.some((prefix) => prefix.split(" ").every((word, i) => tokens[i] === word))
}

function printsLineRange(tokens: string[]): boolean {
  const ranges = (tokens[2] ?? "").split(";")
  return (
    tokens[1] === "-n" &&
    ranges.every((range) => /^\d+(?:,\d+)?p$/.test(range.trim())) &&
    tokens.slice(3).every((arg) => !arg.startsWith("-"))
  )
}

const TOP_DISPLAY_OPTIONS = new Set(["-o", "-O", "-n", "-stats", "-pid", "-user"])

/** Parse option pairs so a display argument cannot masquerade as the sample limit. */
function isSingleTopSample(tokens: string[]): boolean {
  let limited = false
  for (let i = 1; i < tokens.length; i += 2) {
    const option = tokens[i]!
    const value = tokens[i + 1]
    if (option === "-l") {
      if (limited || value !== "1") return false
      limited = true
    } else if (!TOP_DISPLAY_OPTIONS.has(option) || !value || !/^[\w,+]+$/.test(value)) {
      return false
    }
  }
  return limited
}

const DAEMON_SNAPSHOT = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d+)\/(?:memory|health)$/
const CURL_GET_FLAGS = new Set([
  "--fail",
  "--silent",
  "--show-error",
  "--get",
  "-XGET",
  "--request=GET",
])

/** One local GET to stdout. Only permit flags that leave the transfer unchanged. */
function isDaemonSnapshot(tokens: string[]): boolean {
  let found = false
  for (let i = 1; i < tokens.length; i++) {
    const arg = tokens[i]!
    if (/^-[fsSG]+$/.test(arg) || CURL_GET_FLAGS.has(arg)) continue
    if (arg === "-X" || arg === "--request") {
      if (tokens[++i] !== "GET") return false
      continue
    }
    if (found || DAEMON_SNAPSHOT.exec(arg)?.[1] !== String(getDaemonPort())) return false
    found = true
  }
  return found
}

function inspectionAllowed(bin: string, tokens: string[], segment: string): boolean {
  if (bin === "top") return isSingleTopSample(tokens)
  if (bin === "curl") return isDaemonSnapshot(tokens)
  if (bin === "sort") return tokens.slice(1).every((arg) => /^-[hnrbuVf]+$/.test(arg))
  if (bin === "sed") return printsLineRange(tokens)
  if (["bat", "less", "more"].includes(bin)) return false
  const executionOption = /^(-c|--config-env|--exec-path|--ext-diff|--textconv)/
  const git = bin === "git" || (bin === "command" && tokens[1] === "git")
  if (git && tokens.some((arg) => executionOption.test(arg))) return false
  return isReadOnlyInspectionCommand(segment)
}

const SHELL = new Set(["sh", "bash", "zsh", "dash", "ksh"])
const VOLUME_QUERY = /^(?:command\s+(?:-p\s+)?)?(?:\/(?:usr\/)?bin\/)?(?:df|du)(?:\s|$)/

function lightweightSegment(segment: string, depth: number): boolean {
  // Directory variables are safe operands for these queries, never command names.
  if (VOLUME_QUERY.test(segment)) {
    const query = segment.replace(
      /\$(?:HOME|TMPDIR|PWD|\{(?:HOME|TMPDIR|PWD)\})(?=["\s/]|$)/g,
      "/dir"
    )
    return !mayExpand(query)
  }
  if (mayExpand(segment)) return false
  const tokens = tokenizeShellSegment(segment)
  const name = tokens[0]
  if (!name) return true
  const bin = basename(name)
  if (bin !== name && !/^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?s?bin\/[^/]+$/.test(name))
    return false
  if (SHELL.has(bin)) return isRecoveryShell(tokens, depth)
  if (INSPECTION.has(bin) || isCleanup(bin, tokens)) return true
  tokens[0] = bin
  return inspectionAllowed(bin, tokens, segment) || isRecoveryVerb(bin, tokens)
}

function isRecoveryShell(tokens: string[], depth: number): boolean {
  if (tokens.length !== 3 || !/^-(?:l?c|cl)$/.test(tokens[1]!)) return false
  return isDiskRecoveryCommand(tokens[2]!, depth + 1)
}

function isExpansion(char: string, quote: string, next?: string): boolean {
  // In a quoted search pattern a final dollar sign is a literal end anchor.
  if (char === "$") return quote !== '"' || next !== '"'
  return "`<>".includes(char)
}

// Ignore literal data in single quotes, but substitutions still execute inside double quotes.
function mayExpand(command: string): boolean {
  let quote = ""
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!
    if (char === quote) quote = ""
    else if (quote === "'") continue
    else if (char === "\\") i++
    else if (!quote && (char === "'" || char === '"')) quote = char
    else if (isExpansion(char, quote, command[i + 1])) return true
  }
  return !!quote
}

export function isDiskRecoveryCommand(command: string, depth = 0): boolean {
  if (depth > 6) return false
  const normalized = command
    .replace(/\$(?:HOME|TMPDIR|\{HOME\}|\{TMPDIR\})(?=\/)/g, "/home")
    .replace(/[ \t]+2>(?:\/dev\/null|&1)(?=[\s;|&]|$)/g, " ")
  const segments = splitShellSegments(normalized)
  return segments.length > 0 && segments.every((segment) => lightweightSegment(segment, depth))
}

const DIRECTORY_FLAGS = new Set([
  "-C",
  "--dir",
  "--cwd",
  "--prefix",
  "--project-dir",
  "--package-path",
  "--workdir",
])
const DIRECTORY_TOOLS = new Set([
  "pnpm",
  "npm",
  "yarn",
  "bun",
  "npx",
  "git",
  "make",
  "swift",
  "gradle",
  "gradlew",
  "turbo",
  "env",
])

function addDirectoryFlags(tokens: string[], cwd: string, paths: Set<string>): void {
  if (!tokens.some((t) => DIRECTORY_TOOLS.has(basename(t)))) return
  for (const [i, arg] of tokens.entries()) {
    if (arg === "--") break
    if (arg.startsWith("-C") && arg.length > 2) paths.add(resolve(cwd, arg.slice(2)))
    const [flag, value] = arg.split("=", 2)
    if (!DIRECTORY_FLAGS.has(flag!)) continue
    const dir = value ?? tokens[i + 1]
    if (dir) paths.add(resolve(cwd, dir))
  }
}

function nestedShellBody(tokens: string[]): string | undefined {
  const shell = tokens.findIndex((token) => SHELL.has(basename(token)))
  if (shell < 0) return undefined
  const flag = tokens.findIndex((arg, i) => i > shell && /^-[^-]*c/.test(arg))
  return flag > 0 ? tokens[flag + 1] : undefined
}

/** Also check literal directory changes. A nested project may live on another filesystem. */
export function commandDirectories(command: string | null, cwd: string, depth = 0): Set<string> {
  const paths = new Set([cwd])
  if (!command || depth > 6) return paths
  let current = cwd
  for (const part of splitShellSegments(command)) {
    const tokens = tokenizeShellSegment(part)
    if (["cd", "pushd"].includes(tokens[0]!) && tokens[1]) {
      current = resolve(current, tokens.at(-1)!)
      paths.add(current)
    }
    addDirectoryFlags(tokens, current, paths)
    const body = nestedShellBody(tokens)
    if (body) {
      for (const dir of commandDirectories(body, current, depth + 1)) paths.add(dir)
    }
  }
  return paths
}
