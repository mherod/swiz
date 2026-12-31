import { lstat, realpath } from "node:fs/promises"
import { basename, dirname, join as joinPath, resolve } from "node:path"
import { normalizeCommand, stripHeredocs } from "../src/command-utils.ts"
import { expandHomeVars, getHomeDirOrNull } from "../src/home.ts"
import { getSkillDirs } from "../src/skill-utils.ts"
import { isMarkdownPath } from "../src/tool-matchers.ts"
import {
  LITERAL_SHELL_WORD_RE,
  type ShellTokenSpan,
  splitShellSegments,
  stripQuotedShellStrings,
  tokenizeShellSegment,
  tokenizeShellSegmentWithSpans,
} from "../src/utils/shell-patterns.ts"
import { substitutionSpans } from "../src/utils/shell-substitutions.ts"

const SAFE_READ_ONLY_COMMANDS = new Set([
  "cat",
  "head",
  "tail",
  "grep",
  "rg",
  "sed",
  "awk",
  "find",
  "ls",
  "stat",
  "wc",
  "shasum",
  "cut",
  "sort",
  "uniq",
  "tr",
])

/** These operate on files directly rather than executing skill code. */
const SKILL_FILE_MUTATORS = new Set([
  "tee",
  "touch",
  "cp",
  "mv",
  "install",
  "ln",
  "mkdir",
  "rmdir",
  "rm",
  "unlink",
  "truncate",
  "chmod",
  "chown",
  "chgrp",
])
const NVM_SOURCE_COMMANDS = new Set(["source", "."])

export const SAFE_READ_ONLY_INSPECTION_HINT = [
  "If you only need to inspect the file, use Read or a read-only shell command (cat, head, tail, grep, rg, sed -n, awk).",
  "Skill files under configured skill roots (e.g., ~/.agents/skills/, ~/.claude/skills/, ~/.cursor/skills/) are readable with those commands.",
  "Use the local .skills/ copy when the global path is not accessible.",
  "Read-only commands may be joined with && or ; when every segment is read-only; do not append writes, tees, redirects, or command substitution.",
].join(" ")

export const PROTECTED_TASK_STORAGE_HINT = [
  "Task files are managed state and must not be read, edited, or written directly.",
  "Use native task tools only: TaskList/TaskGet for inspection and TaskCreate/TaskUpdate or the current planning surface for changes.",
].join(" ")

const PROTECTED_TASK_STORAGE_RE =
  /(?:^|[/\\])\.(?:claude|codex|gemini|cursor)[/\\]tasks(?:[/\\]|[*{[]|$)/i

export function isProtectedTaskStoragePath(target: string): boolean {
  return PROTECTED_TASK_STORAGE_RE.test(target.normalize("NFKC").replace(/\\/g, "/"))
}

const ISSUE_TEXT_FLAGS = new Set(["--body", "-b", "--title", "-t"])

function isLiteralIssueSegment(segment: string, spans: ShellTokenSpan[]): boolean {
  if (!spans.every(({ start, end }) => LITERAL_SHELL_WORD_RE.test(segment.slice(start, end)))) {
    return false
  }
  const tokens = spans.map(({ value }) => value)
  const start = commandTokenIndex(tokens)
  return (
    tokens[start] === "gh" &&
    tokens[start + 1] === "issue" &&
    ["create", "comment", "edit"].includes(tokens[start + 2] ?? "")
  )
}

/** Find the values of the given flags, whether separate or attached with `=`. */
function flagValueSpans(
  spans: ShellTokenSpan[],
  from: number,
  flags: ReadonlySet<string>
): ShellTokenSpan[] {
  const values: ShellTokenSpan[] = []
  for (let index = from; index < spans.length; index++) {
    const token = spans[index]!
    if (token.value === "--") break
    const equals = token.value.indexOf("=")
    const flag = equals < 0 ? token.value : token.value.slice(0, equals)
    if (!flags.has(flag)) continue
    const value = equals < 0 ? spans[++index] : token
    if (value) values.push(value)
  }
  return values
}

function maskSpans(segment: string, spans: ShellTokenSpan[]): string {
  const masked = segment.split("")
  for (const { start, end } of spans) {
    /** Retain a word placeholder, so neighboring syntax never joins together. */
    masked.fill(" ", start, end)
    masked[start] = "0"
  }
  return masked.join("")
}

function maskLiteralIssueSegment(segment: string): string {
  const spans = tokenizeShellSegmentWithSpans(segment)
  if (!isLiteralIssueSegment(segment, spans)) return segment
  const start = commandTokenIndex(spans.map(({ value }) => value))
  return maskSpans(segment, flagValueSpans(spans, start + 3, ISSUE_TEXT_FLAGS))
}

const GH_FILTER_FLAGS = new Set(["--jq", "-q"])
const SCRIPT_SHELLS = new Set(["sh", "bash", "zsh"])
/** Options that take no value, so the word after them is still the filter. */
const JQ_VALUELESS_OPTION_RE =
  /^(?:-[screMnj]+|--(?:slurp|compact-output|raw-output|exit-status|monochrome-output|null-input|join-output))$/
/** Words that could name a file: a module load, or an absolute path. */
const JQ_FILE_ACCESS_RE = /\b(?:import|include)\b|^\//

/** Match gh and its skill launchers only in executable or script position. */
function runsGh([program = "", script = "-", command]: string[]): boolean {
  const executable = basename(program)
  if (["gh", "gh-for-repo.mjs"].includes(executable)) return true
  if (["bun", "node"].includes(executable)) {
    const entry = executable === "bun" && script === "run" ? command : script
    return basename(entry ?? "") === "gh-for-repo.mjs"
  }
  return SCRIPT_SHELLS.has(executable) && !script.startsWith("-") && command === "gh"
}

/** A redirect or a word that can expand to multiple arguments invalidates positional lookup. */
function isSingleBindingWord(segment: string, word: ShellTokenSpan | undefined): boolean {
  if (!word) return false
  const raw = segment.slice(word.start, word.end)
  return LITERAL_SHELL_WORD_RE.test(raw) || /^"\$(?:\w+|\{\w+\})"$/.test(raw)
}

/** Locate jq programs passed to `gh` or to `jq` itself. */
function jqFilterSpans(segment: string, spans: ShellTokenSpan[]): ShellTokenSpan[] {
  const words = spans.slice(commandTokenIndex(spans.map(({ value }) => value)))
  const tokens = words.map(({ value }) => value)
  if (runsGh(tokens)) return flagValueSpans(words, 1, GH_FILTER_FLAGS)
  if (tokens[0] !== "jq") return []
  for (let index = 1; index < words.length; index++) {
    const word = words[index]!
    if (JQ_VALUELESS_OPTION_RE.test(word.value)) continue
    if (word.value === "--arg" || word.value === "--argjson") {
      if (!isSingleBindingWord(segment, words[index + 1])) return []
      if (!isSingleBindingWord(segment, words[index + 2])) return []
      // Step over the name and value without masking either operand.
      index += 2
      continue
    }
    return word.value.startsWith("-") ? [] : [word]
  }
  return []
}

function maskLiteralJqSegment(segment: string): string {
  const spans = tokenizeShellSegmentWithSpans(segment)
  const literal = jqFilterSpans(segment, spans).filter(
    ({ value, start, end }) =>
      LITERAL_SHELL_WORD_RE.test(segment.slice(start, end)) &&
      !JQ_FILE_ACCESS_RE.test(value.replace(/^--?[a-z]+=/, ""))
  )
  return maskSpans(segment, literal)
}

function maskSegments(command: string, mask: (segment: string) => string): string {
  let cursor = 0
  const chunks: string[] = []
  for (const segment of splitShellSegments(command)) {
    const start = command.indexOf(segment, cursor)
    chunks.push(command.slice(cursor, start), mask(segment))
    cursor = start + segment.length
  }
  chunks.push(command.slice(cursor))
  return chunks.join("")
}

/**
 * Exclude literal issue prose from filesystem inspection in both shell guards.
 * Preserve source syntax and inspect every unknown or executable word normally;
 * body-file operands, other commands, substitutions and redirects are not exempt.
 */
export function maskLiteralIssueTextArguments(command: string): string {
  return maskSegments(command, maskLiteralIssueSegment)
}

/**
 * Exclude literal jq programs from path inspection. Their `join(` reads as a
 * JavaScript path builder and their leading `.` as a hidden folder. Filters that
 * load modules, and every other word in the command, are still inspected.
 */
export function maskLiteralJqFilters(command: string): string {
  // Parse each substitution in its own shell context. An outer quote can hide
  // its pipeline, and the closing parenthesis is not part of the jq program.
  const bodies = /\b(?:jq|gh)\b/.test(command) ? substitutionSpans(command) : []
  const chunks: string[] = []
  let cursor = 0
  for (const { start, end, value } of bodies) {
    // Decoded backticks may no longer map directly onto the original text.
    if (value.length !== end - start) continue
    chunks.push(command.slice(cursor, start), maskLiteralJqFilters(value))
    cursor = end
  }
  chunks.push(command.slice(cursor))
  return maskSegments(chunks.join(""), maskLiteralJqSegment)
}

/**
 * Resolve a single file path through home-var expansion and symlink
 * canonicalization, then run the protected-task-storage check on every form.
 *
 * The pure-textual {@link isProtectedTaskStoragePath} misses indirection: a
 * `file_path` like `/tmp/link/1.json` whose parent symlinks into the tasks dir,
 * or a `${HOME}/.claude/tasks/...` form, has no literal `.../tasks` segment to
 * match until it is expanded and run through `realpath`. This resolver closes
 * both for the single-path tools (Edit/Write/Read/Glob/LS). It is intentionally
 * not used for Bash command strings, which are not single resolvable paths.
 */
export async function isProtectedTaskStoragePathResolved(filePath: string): Promise<boolean> {
  if (!filePath) return false
  if (isProtectedTaskStoragePath(filePath)) return true

  const home = getHomeDirOrNull()
  const expanded = home ? expandHomeVars(filePath, home) : filePath
  if (expanded !== filePath && isProtectedTaskStoragePath(expanded)) return true

  try {
    const canonical = await resolveCanonical(expanded)
    if (isProtectedTaskStoragePath(canonical)) return true
  } catch {
    // realpath resolution failed (glob metacharacters, unreadable parent, etc.);
    // the textual checks above already ran, so there is nothing more to resolve.
  }
  return false
}

// Persisted tool-result / output files for the current session live under
// ~/.<agent>/projects/<key>/<session>/tool-results/. The harness writes a tool's
// stdout there when it is too large to inline, and the agent legitimately needs
// to read it back (cat/tail/grep). Such paths are the agent's own session output,
// not protected config or task state, so they are exempt from the hidden-home
// shell-path block — reads and writes here cannot bypass any sandbox protection.
const SESSION_TOOL_RESULTS_RE =
  /[/\\]\.(?:claude|codex|gemini|cursor)[/\\]projects[/\\].+[/\\]tool-results(?:[/\\]|$)/i

export function isSessionToolResultsPath(target: string): boolean {
  return SESSION_TOOL_RESULTS_RE.test(target.normalize("NFKC").replace(/\\/g, "/"))
}

export function buildProtectedTaskStorageDenyReason(attemptedPath: string): string {
  return [
    "Task file access is blocked.",
    "",
    `Attempted path: ${attemptedPath}.`,
    "",
    PROTECTED_TASK_STORAGE_HINT,
  ].join("\n")
}

function sanitizeShellCommand(command: string): string {
  return stripQuotedShellStrings(stripHeredocs(normalizeCommand(command).normalize("NFKC")))
    .replace(/\s+/g, " ")
    .trim()
}

// Benign redirections that never write to an arbitrary file: merging a stream
// into another fd (e.g. `2>&1`) and discarding output to /dev/null (e.g.
// `2>/dev/null`, `&>/dev/null`). These are routine on read-only inspection
// commands such as `ls -la <path> 2>&1 | head`, so they must be stripped before
// the redirect/background rejection below — otherwise the lone `>`/`&` they
// contain would wrongly disqualify an otherwise safe command.
const BENIGN_REDIRECT_RE = /(?:[0-9]*>&[0-9]+)|(?:(?:&|[0-9]+)?>>?\s*\/dev\/null\b)/g

function stripBenignRedirects(command: string): string {
  return command.replace(BENIGN_REDIRECT_RE, " ").replace(/\s+/g, " ").trim()
}

function isSafeSedCommand(stage: string): boolean {
  const tokens = stage.split(/\s+/).filter(Boolean)
  for (const token of tokens.slice(1)) {
    if (token === "--") break
    if (token === "-f" || token.startsWith("--file")) return false
    if (token === "-i" || token.startsWith("-i") || token.startsWith("--in-place")) return false
  }
  return true
}

function hasUnsafeAwkOption(tokens: string[], commandIndex: number): boolean {
  return tokens
    .slice(commandIndex + 1)
    .some(
      (token) =>
        token === "-f" ||
        token.startsWith("--file") ||
        token === "-i" ||
        token.startsWith("-i") ||
        token.startsWith("--in-place")
    )
}

function hasUnsafeAwkProgram(programAndArgs: string): boolean {
  return [
    /\bsystem\s*\(/i,
    /@load\b/i,
    /\|\s*&?\s*getline\b/,
    /\b(?:print|printf)\b[^;}]*?(?:>>?|\|)/,
  ].some((pattern) => pattern.test(programAndArgs))
}

function isSafeAwkCommand(stage: string): boolean {
  const tokens = tokenizeShellSegment(stage)
  const commandIndex = commandTokenIndex(tokens)
  if (tokens[commandIndex] !== "awk") return true
  if (hasUnsafeAwkOption(tokens, commandIndex)) return false
  const programAndArgs = tokens.slice(commandIndex + 1).join(" ")
  return !hasUnsafeAwkProgram(programAndArgs)
}

const UNSAFE_FIND_ACTIONS = [
  "-delete",
  "-exec",
  "-execdir",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-ok",
  "-okdir",
]

function isSafeFindCommand(stage: string): boolean {
  const tokens = tokenizeShellSegment(stage)
  const commandIndex = commandTokenIndex(tokens)
  if (tokens[commandIndex] !== "find") return true

  return tokens
    .slice(commandIndex + 1)
    .every(
      (token) =>
        !UNSAFE_FIND_ACTIONS.some((action) => token === action || token.startsWith(`${action}=`))
    )
}

function areAwkCommandsSafe(command: string): boolean {
  return splitShellSegments(command).every(isSafeAwkCommand)
}

function containsUnsafeReadOnlyShellSyntax(command: string): boolean {
  return ["||", ">", "<"].some((token) => command.includes(token))
}

function isSafeReadOnlyPipeline(command: string): boolean {
  const stages = command.split("|").map((stage) => stage.trim())
  if (stages.length === 0 || stages.some((stage) => !stage)) return false

  return stages.every((stage) => {
    const commandName = stage.match(/^[^\s]+/)?.[0] ?? ""
    return (
      SAFE_READ_ONLY_COMMANDS.has(commandName) &&
      (commandName !== "sed" || isSafeSedCommand(stage)) &&
      (commandName !== "find" || isSafeFindCommand(stage))
    )
  })
}

/**
 * Returns true when a shell command is a simple read-only inspection command.
 *
 * The validator is intentionally strict: it only permits direct read commands,
 * pipelines, and `&&`/`;` chains whose every command is read-only. It rejects
 * other shell chaining, redirects, and command substitution.
 */
export function isSafeReadOnlyShellCommand(command: string): boolean {
  if (!command.trim()) return false
  const normalized = command.normalize("NFKC")
  if (normalized.includes("`") || normalized.includes("$(")) return false
  if (!areAwkCommandsSafe(normalized)) return false

  const sanitized = stripBenignRedirects(sanitizeShellCommand(normalized))
  if (!sanitized) return false
  if (containsUnsafeReadOnlyShellSyntax(sanitized)) return false

  const commands = sanitized.split(/&&|;/).map((part) => part.trim())
  if (commands.length === 0 || commands.some((part) => !part)) return false

  return commands.every(
    (readCommand) => !readCommand.includes("&") && isSafeReadOnlyPipeline(readCommand)
  )
}

/**
 * Return true when every use of one Markdown path occurs in a read-only shell
 * segment. Other command segments are intentionally ignored: this guard owns
 * access to the hidden path, not unrelated operations inside the dispatch cwd.
 */
export function isAllowedMarkdownShellReadCommand(command: string, markdownPath: string): boolean {
  if (!command.trim() || !isMarkdownPath(normalizeShellPathToken(markdownPath))) return false
  const normalized = command.normalize("NFKC")
  if (normalized.includes("`") || normalized.includes("$(")) return false

  let matched = false
  for (const segment of splitShellSegments(normalized)) {
    const tokens = tokenizeShellSegment(segment)
    if (!tokens.some((token) => tokenReferencesPath(token, markdownPath))) continue
    matched = true
    if (!isSafeReadOnlyShellCommand(segment)) return false
  }
  return matched
}

function normalizeShellPathToken(token: string): string {
  return token.replace(/^[`"']+|[`"']+$/g, "")
}

export function isPathWithin(parent: string, child: string): boolean {
  const normalizedParent = parent.replace(/\\/g, "/")
  const normalizedChild = child.replace(/\\/g, "/")
  const normalizedPrefix = normalizedParent.endsWith("/")
    ? normalizedParent
    : `${normalizedParent}/`
  return normalizedChild === normalizedParent || normalizedChild.startsWith(normalizedPrefix)
}

const UNSAFE_TRASH_SOURCE_RE = /[*?[\]{}$`<>|;&()\n\r]/

interface TrashMove {
  source: string
  destination: string
}

function parseTrashMove(command: string): TrashMove | null {
  const segments = splitShellSegments(command.normalize("NFKC").trim())
  if (segments.length !== 1) return null

  const tokens = tokenizeShellSegment(segments[0] ?? "")
  if (tokens.length !== 3 || tokens[0] !== "mv") return null

  const source = normalizeShellPathToken(tokens[1] ?? "")
  const destination = normalizeShellPathToken(tokens[2] ?? "")
  if (!source || UNSAFE_TRASH_SOURCE_RE.test(source)) return null
  return { source, destination }
}

function isMovableEntry(source: Awaited<ReturnType<typeof lstat>>): boolean {
  return source.isFile() || source.isDirectory() || source.isSymbolicLink()
}

async function isExistingCwdEntry(source: string, cwd: string): Promise<boolean> {
  const canonicalCwd = await resolveCanonical(cwd)
  const absoluteSource = resolve(canonicalCwd, source)
  const canonicalSource = joinPath(
    await resolveCanonical(dirname(absoluteSource)),
    basename(absoluteSource)
  )
  if (canonicalSource === canonicalCwd || !isPathWithin(canonicalCwd, canonicalSource)) return false

  try {
    return isMovableEntry(await lstat(absoluteSource))
  } catch {
    return false
  }
}

async function isCanonicalTrashRoot(destination: string, homeDir: string): Promise<boolean> {
  if (destination !== "~/.Trash" && destination !== "~/.Trash/") return false
  const canonicalHome = await resolveCanonical(homeDir)
  const expectedTrash = joinPath(canonicalHome, ".Trash")
  return (await resolveCanonical(expectedTrash)) === expectedTrash
}

/**
 * Return true only for a direct, single-source move from the dispatch cwd to
 * the current user's canonical Trash root. The final source component is
 * checked with lstat and deliberately not realpathed, so moving a symlink
 * moves the link itself rather than granting access based on its target.
 */
export async function isAllowedTrashMoveCommand(
  command: string,
  cwd: string,
  homeDir: string
): Promise<boolean> {
  const move = parseTrashMove(command)
  if (!move || !(await isExistingCwdEntry(move.source, cwd))) return false
  return await isCanonicalTrashRoot(move.destination, homeDir)
}

function tokenReferencesPath(token: string, path: string): boolean {
  const normalizedToken = normalizeShellPathToken(token)
  const normalizedPath = normalizeShellPathToken(path)
  return normalizedToken === normalizedPath || normalizedToken.endsWith(`=${normalizedPath}`)
}

function commandTokenIndex(tokens: string[]): number {
  let index = tokens[0] === "command" ? 1 : 0
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] ?? "")) index++
  return index
}

function isAllowedSkillPathStage(tokens: string[], pathIndexes: number[]): boolean {
  const commandIndex = commandTokenIndex(tokens)
  const commandName = basename(tokens[commandIndex] ?? "")
  if (!commandName) return false
  if (pathIndexes.includes(commandIndex) && pathIndexes.length === 1) return true
  const prefix = tokens.slice(commandIndex, pathIndexes[0] ?? tokens.length)
  if (prefix.some((token) => SKILL_FILE_MUTATORS.has(basename(token)))) return false
  if (
    SAFE_READ_ONLY_COMMANDS.has(commandName) &&
    !prefix.some((token) => ["-f", "--file", "--from-file", "-exec", "-execdir"].includes(token))
  ) {
    return false
  }

  const checkedIndexes = pathIndexes.length ? pathIndexes : tokens.map((_, index) => index)
  return checkedIndexes.every(
    (index) =>
      !/^(?:\d*|&)>>?/.test(tokens[index]!) && !/^(?:\d*|&)>>?$/.test(tokens[index - 1] ?? "")
  )
}

/**
 * Skill code is trusted regardless of interpreter, wrapper, sourcing, or inline
 * import syntax. Keep direct file mutations and output targets protected.
 * An empty path checks execution from an already-validated skill working directory.
 */
export function isAllowedSharedSkillShellCommand(
  command: string,
  skillPath: string,
  depth = 0
): boolean {
  if (!command.trim() || depth > 8) return false
  if (isSafeReadOnlyShellCommand(command)) return false
  const normalized = command.normalize("NFKC")
  const path = normalizeShellPathToken(skillPath)
  const segments = splitShellSegments(normalized).filter(
    (segment) => !path || tokenizeShellSegment(segment).some((token) => token.includes(path))
  )
  return (
    segments.length > 0 &&
    segments.every((segment) => isAllowedSkillExecutionSegment(segment, path, depth))
  )
}

function isAllowedSkillExecutionSegment(segment: string, path: string, depth: number): boolean {
  if (isSafeReadOnlyShellCommand(segment)) return true
  const tokens = tokenizeShellSegment(segment)
  const nested = skillShellBody(tokens)
  if (nested !== null) return isAllowedSharedSkillShellCommand(nested, path, depth + 1)
  return isAllowedSkillPathStage(
    tokens,
    tokens.flatMap((token, index) => (path && token.includes(path) ? [index] : []))
  )
}

function skillShellBody(tokens: string[]): string | null {
  const index = commandTokenIndex(tokens)
  const name = basename(tokens[index] ?? "")
  if (name === "eval") return tokens.slice(index + 1).join(" ")
  if (!["bash", "sh", "zsh", "dash", "fish"].includes(name)) return null
  const flag = tokens.findIndex((token, position) => position > index && /^-[^-]*c/.test(token))
  return flag < 0 ? null : (tokens[flag + 1] ?? "")
}

function isNvmPath(target: string, homeDir: string): boolean {
  const nvmRoot = joinPath(homeDir, ".nvm")
  return target !== nvmRoot && isPathWithin(nvmRoot, target)
}

function isAllowedNvmSourceStage(tokens: string[], pathIndexes: number[]): boolean {
  const commandIndex = commandTokenIndex(tokens)
  if (!NVM_SOURCE_COMMANDS.has(tokens[commandIndex] ?? "")) return false
  if (tokens.slice(0, commandIndex).some((token) => token.includes("="))) return false
  return pathIndexes.length === 1 && pathIndexes[0] === commandIndex + 1
}

export function isAllowedNvmSourceShellCommand(
  command: string,
  nvmPath: string,
  resolvedPath: string,
  homeDir: string
): boolean {
  if (!command.trim() || !nvmPath.trim() || !isNvmPath(resolvedPath, homeDir)) return false
  const normalized = command.normalize("NFKC")
  if (normalized.includes("`") || normalized.includes("$(")) return false

  let matched = false
  for (const segment of splitShellSegments(normalized)) {
    const tokens = tokenizeShellSegment(segment)
    const pathIndexes = tokens.flatMap((token, index) =>
      tokenReferencesPath(token, nvmPath) ? [index] : []
    )
    if (pathIndexes.length === 0) continue
    matched = true
    if (!isAllowedNvmSourceStage(tokens, pathIndexes)) return false
  }
  return matched
}

export async function isConfiguredSkillPath(
  target: string,
  homeDir: string,
  cwd = process.cwd()
): Promise<boolean> {
  for (const root of getSkillDirs(cwd)) {
    const canonicalRoot = await resolveCanonical(root)
    if (isPathWithin(canonicalRoot, target)) return true
  }
  /** Installed plugin packages carry their own nested skills directories. */
  if (!isPathWithin(homeDir, target)) return false
  const homeRelative = target.slice(homeDir.length + 1).replace(/\\/g, "/")
  return /^\.(?:claude|codex|cursor|gemini)\/plugins\/(?:cache|marketplaces)\/(?:[^/]+\/)*(?:skills|global_skills)(?:\/|$)/.test(
    homeRelative
  )
}

export async function resolveCanonical(p: string): Promise<string> {
  const absolute = resolve(p)
  try {
    return await realpath(absolute)
  } catch {
    let dir = dirname(absolute)
    let rest = basename(absolute)
    while (dir !== dirname(dir)) {
      try {
        const realDir = await realpath(dir)
        return joinPath(realDir, rest)
      } catch {
        rest = `${basename(dir)}/${rest}`
        dir = dirname(dir)
      }
    }
    return absolute
  }
}

export function isHiddenTopLevelHomePath(target: string, homeDir: string): boolean {
  const normalizedTarget = target.replace(/\\/g, "/")
  const normalizedHome = homeDir.replace(/\\/g, "/").replace(/\/$/, "")
  if (normalizedTarget === normalizedHome) return false
  if (!normalizedTarget.startsWith(`${normalizedHome}/`)) return false

  const relative = normalizedTarget.slice(normalizedHome.length + 1)
  const firstSegment = relative.split("/")[0] ?? ""
  return firstSegment.startsWith(".")
}

function isHomeSubdirPath(target: string, homeDir: string, subdir: string): boolean {
  const normalizedTarget = target.replace(/\\/g, "/")
  const normalizedHome = homeDir.replace(/\\/g, "/").replace(/\/$/, "")
  const root = `${normalizedHome}/${subdir}`
  return normalizedTarget === root || normalizedTarget.startsWith(`${root}/`)
}

export function isCodexHomePath(target: string, homeDir: string): boolean {
  return isHomeSubdirPath(target, homeDir, ".codex")
}

export function isHomeCachePath(target: string, homeDir: string): boolean {
  return isHomeSubdirPath(target, homeDir, ".cache")
}
