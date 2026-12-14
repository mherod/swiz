#!/usr/bin/env bun

// PreToolUse hook: Block banned Bash commands and guide to safe alternatives.
// Rules with severity "warn" allow the command through with a gentle nudge.
// Rules with severity "deny" (default) block the command entirely.

import type { Stats } from "node:fs"
import { lstat, realpath, stat } from "node:fs/promises"
import { basename, resolve } from "node:path"
import {
  extractExecutableSubcommands,
  findNonCanonicalGitInvocation,
  type NonCanonicalGitInvocation,
  normalizeCommand,
} from "../src/command-utils.ts"
import { resolveShellCwd } from "../src/cwd.ts"
import { isPathWithinRoot, resolveProjectIdentity } from "../src/project-identity.ts"
import {
  preToolUseAllow,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizToolHook,
} from "../src/SwizHook.ts"
import { toolHookInputSchema } from "../src/schemas.ts"
import {
  formatSkillReferenceForAgent,
  getRecentlyInvokedSkillsForCurrentSession,
  resolveSkillRecencyOptions,
  skillExistsForHookPayload,
} from "../src/skill-utils.ts"
import { isBannedBrowserTool, isShellTool } from "../src/tool-matchers.ts"
import { packagePolicyContext } from "../src/utils/bun-command-policy.ts"
import { detectPackageManagerDetails } from "../src/utils/package-detection.ts"
import {
  extractCodexExecCommands,
  extractCodexToolCalls,
  findGitCommitAttribution,
  hasGhFlag,
  hasGitNoVerifyFlag,
  hasGitStashMutation,
  hasGitTrailerFlag,
  hasUnsafeGitPushForceFlag,
  parseGitInvocationTokens,
  SHELL_BRACE_EXPANSION_WRITE_RE,
  SHELL_HERESTRING_REDIRECT_RE,
  SHELL_PROC_SUB_WRITE_RE,
  SHELL_PROCESS_SUBSTITUTION_INPUT_RE,
  SHELL_SEGMENT_BOUNDARY,
  SHELL_TEE_PIPE_WRITE_RE,
  shellSegmentCommandRe,
  splitShellSegments,
  stripQuotedShellStrings,
  tokenizeShellSegment,
} from "../src/utils/shell-patterns.ts"
import { extractReadFilePaths } from "../src/utils/transcript.ts"

interface Rule {
  /** Returns true if this rule matches the command. */
  match: (command: string) => boolean
  message: string
  /** "deny" blocks the command. "warn" allows it with a hint. Default: "deny". */
  severity?: "deny" | "warn"
  /**
   * Set to true for rules that must inspect argument *content* (e.g. commit
   * message body) rather than command structure.  These rules receive the
   * original, unstripped command so quoted-string content is still visible.
   * All other rules receive the quote-stripped command to prevent false
   * positives when banned tokens appear inside string literals.
   */
  useRawCommand?: true
}

const GREP_CMD_RE = /(?:^|\|\s*)grep\s/
const CD_CMD_RE = shellSegmentCommandRe("cd(?:\\s|$)")
const FIND_CMD_RE = shellSegmentCommandRe("find\\s")
// Only block awk when it writes output to a file (redirect or tee -i).
// Read-only awk (stdout extraction, --help, pipelines) is permitted.
const AWK_REDIRECT_RE = shellSegmentCommandRe("awk\\s[^|;&]*>\\s*\\S")
const AWK_TEE_INPLACE_RE = /awk\b.*\|\s*tee\s+-i\b/
const PERL_FILE_READ_RE = shellSegmentCommandRe(
  "perl\\s+(?:-[^|;&\\s]*[np][^|;&\\s]*\\s+)+[^|;&]*\\S"
)
// Only block sed when it writes files in-place (-i/--in-place) or redirects output to a file.
// Read-only sed (e.g. sed -n '...' file, sed '...' file | ...) is permitted.
const SED_CMD_RE = shellSegmentCommandRe("sed(?:\\s|$)", "g")
const SED_VALUE_LONG_FLAGS = new Set(["--expression", "--file"])
const TOUCH_CMD_RE = shellSegmentCommandRe("touch(?:\\s|$)")
const PYTHON_CMD_RE = shellSegmentCommandRe("python3?(?:\\s|$)")
const NODE_TS_NODE_CMD_RE = shellSegmentCommandRe("(node|ts-node)\\s")
const PLAYWRIGHT_WRAPPERS = new Set(["command", "exec", "env", "noglob", "builtin"])
const PLAYWRIGHT_RUNNERS = new Set(["npx", "bunx", "bun", "pnpm", "npm", "yarn"])
const PLAYWRIGHT_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"])
const CODEX_EXEC_TOOLS = new Set(["exec", "functions.exec"])
const PLAYWRIGHT_DENIAL =
  "Do not use `playwright-cli` or `playwriter`, including package-runner and shell-wrapper invocations. Use the available browser automation tools instead."
const BROWSER_TOOL_DENIAL =
  "Do not use Chrome DevTools, Playwright, or Puppeteer MCP tools. Use the available computer-use browser tools (cua_repl) instead."
const PLAYWRIGHT_VALUE_FLAGS: Record<string, Set<string>> = {
  env: new Set(["-u", "--unset", "-C", "--chdir"]),
  exec: new Set(["-a"]),
  npx: new Set(["-p", "--package", "--registry", "--cache", "--userconfig"]),
  bunx: new Set(["-p", "--package"]),
  npm: new Set(["-p", "--package", "--registry", "--cache", "--userconfig"]),
}

function isPlaywrightCallOption(executable: string, option: string): boolean {
  return (executable === "npx" || executable === "npm") && /^(?:-c|--call)(?:=|$)/.test(option)
}

function skipPlaywrightOptions(tokens: string[], start: number, executable: string): number {
  let index = start
  while (tokens[index]?.startsWith("-")) {
    if (isPlaywrightCallOption(executable, tokens[index]!)) break
    const option = tokens[index++]!
    if (option === "--") break
    if (executable === "command" && /^-[p]*[vV]/.test(option)) return tokens.length
    if (PLAYWRIGHT_VALUE_FLAGS[executable]?.has(option)) index++
  }
  return index
}

function playwrightExecutableIndex(tokens: string[]): number {
  let index = 0
  while (index < tokens.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index]!)) {
      index++
      continue
    }
    const executable = basename(tokens[index]!)
    if (!PLAYWRIGHT_WRAPPERS.has(executable)) break
    index = skipPlaywrightOptions(tokens, index + 1, executable)
  }
  return index
}

export function hasPlaywrightCliCommand(command: string): boolean {
  return (
    extractExecutableSubcommands(command).some(hasPlaywrightCliCommand) ||
    splitShellSegments(normalizeCommand(command)).some((segment) =>
      hasPlaywrightCliTokens(tokenizeShellSegment(segment))
    )
  )
}

function playwrightShellBody(tokens: string[], start: number): string {
  for (let index = start; index < tokens.length; index++) {
    const option = tokens[index]!
    if (option === "--command" || /^-[^-]*c/.test(option)) {
      return tokens[index + 1] ?? ""
    }
    if (option.startsWith("--command=")) return option.slice("--command=".length)
    if (!option.startsWith("-")) break
  }
  return ""
}

function hasPlaywrightRunnerCommand(tokens: string[], index: number, executable: string): boolean {
  if (executable === "bun") {
    if (tokens[index++] !== "x") return false
  } else if (!["npx", "bunx"].includes(executable)) {
    if (!new Set(["exec", "dlx"]).has(tokens[index++] ?? "")) return false
  }
  index = skipPlaywrightOptions(tokens, index, executable)
  const option = tokens[index] ?? ""
  if (isPlaywrightCallOption(executable, option)) {
    const body = option.includes("=") ? option.slice(option.indexOf("=") + 1) : tokens[index + 1]
    return hasPlaywrightCliCommand(body ?? "")
  }
  return hasPlaywrightCliTokens(tokens.slice(index))
}

function hasPlaywrightCliTokens(tokens: string[]): boolean {
  const index = playwrightExecutableIndex(tokens)
  const executable = basename(tokens[index] ?? "")
  if (PLAYWRIGHT_SHELLS.has(executable)) {
    return hasPlaywrightCliCommand(playwrightShellBody(tokens, index + 1))
  }
  if (PLAYWRIGHT_RUNNERS.has(executable)) {
    return hasPlaywrightRunnerCommand(tokens, index + 1, executable)
  }
  return /^(?:playwright-cli|playwriter)(?:@[^\s]+)?$/.test(executable)
}

// Generic shell output redirects to files — excludes fd-to-fd (2>&1) and /dev/ paths.
// Matches: plain > / >>, &> / &>>, numbered N> / N>>, and noclobber-bypass >|.
// Safe fd-to-fd forms (2>&1, >&2) are excluded via lookbehind/lookahead guards.
// Lookaheads exclude: fd-to-fd (&), /dev/ paths, process-substitution `>(cmd)` and `> >(cmd)`.
const SHELL_REDIRECT_PLAIN_RE = /(?<![0-9&])>>?(?!\s*\/dev\/)(?!\s*[&])(?!\s*>\()(?!\s*\()/
const SHELL_REDIRECT_BOTH_RE = /&>>?(?!\s*\/dev\/)(?!\s*[&>])/
const SHELL_REDIRECT_NUMBERED_RE = /\d>>?(?!\s*\/dev\/)(?!\s*[&>])/
// Matches tee writing to a named file (not /dev/ special paths).
const SHELL_TEE_WRITE_RE = /\btee\s+(?!\/dev\/)/
// Matches heredoc writes: `cat <<EOF > file` or `tee file <<EOF` patterns.
// Detects <<, <<-, or <<<  combined with a redirect to a named file (not /dev/).
const SHELL_HEREDOC_WRITE_RE = /<<-?\s*['"]?\w+['"]?[^|&;]*>(?!\s*[&>])(?!\s*\/dev\/)/

const DESTRUCTIVE_FIRST_CMDS = new Set(["rm", "rmdir", "unlink", "shred"])
// Pipe to xargs then rm — allow flags between xargs and rm (`xargs -r rm`, `xargs -0 rm -rf`).
const DESTRUCTIVE_CHAIN_RE = /(?:\|\s*xargs(?:\s+-\S+)*\s+rm\b|&&\s*rm\b|;\s*rm\b)/
const FIND_DELETE_RE = /find\s.*-delete/
const FIND_EXEC_RM_RE = /find\s.*-exec\s+rm\s/

const CD_BANNED_MESSAGE =
  "Do not use `cd`. Changing directory loses workspace context.\n\nInstead, use one of these approaches:\n  • Absolute paths: `git status /path/to/repo`\n  • Tool directory flags: `git -C /repo status`, `pnpm --prefix /path test`\n  • Workspace filters: `pnpm --filter @scope/app test` (for monorepos)\n  • Read tool: Use Read or Glob tools for file operations (no cd needed)"

function buildCdDenyMessage(cwd: string): string {
  return `${CD_BANNED_MESSAGE}\n\nCurrent directory: ${cwd}`
}

function isDestructiveDelete(c: string): boolean {
  const first = c.trimStart().split(/\s+/)[0]
  if (DESTRUCTIVE_FIRST_CMDS.has(first ?? "")) return true
  return DESTRUCTIVE_CHAIN_RE.test(c) || FIND_DELETE_RE.test(c) || FIND_EXEC_RM_RE.test(c)
}

function sedSegmentArgs(command: string, match: RegExpMatchArray): string[] {
  const matchIndex = match.index ?? 0
  const sedIndex = match[0].lastIndexOf("sed")
  const argsStart = matchIndex + sedIndex + "sed".length
  const rest = command.slice(argsStart)
  const segmentEnd = rest.search(/[|;&]/)
  const segment = segmentEnd === -1 ? rest : rest.slice(0, segmentEnd)
  return segment.trim().split(/\s+/).filter(Boolean)
}

function sedShortFlagRequiresValue(token: string): boolean {
  if (!token.startsWith("-") || token === "-" || token.startsWith("--")) return false
  const flags = token.slice(1)
  return !flags.includes("i") && /[ef]/.test(flags)
}

function isSedInPlaceFlag(token: string): boolean {
  if (token === "--in-place" || token.startsWith("--in-place=")) return true
  if (!token.startsWith("-") || token === "-" || token.startsWith("--")) return false
  return token.slice(1).includes("i")
}

function isSedInlineValueFlag(token: string): boolean {
  return token.startsWith("--expression=") || token.startsWith("--file=")
}

function sedFlagConsumesNextToken(token: string): boolean {
  return SED_VALUE_LONG_FLAGS.has(token) || sedShortFlagRequiresValue(token)
}

function hasSedInPlaceFlag(command: string): boolean {
  for (const match of command.matchAll(SED_CMD_RE)) {
    const args = sedSegmentArgs(command, match)
    for (let i = 0; i < args.length; i++) {
      const token = args[i] ?? ""
      if (token === "--") break
      if (isSedInlineValueFlag(token)) continue
      if (isSedInPlaceFlag(token)) return true
      if (sedFlagConsumesNextToken(token)) i++
    }
  }
  return false
}

/**
 * Extract the target file path from a plain `>` or `>>` redirect.
 * Returns the resolved absolute path, or null if no redirect target is found.
 */
function expandTilde(p: string): string {
  if (!p.startsWith("~/") && p !== "~") return p
  const home = process.env.HOME ?? ""
  return p === "~" ? home : `${home}${p.slice(1)}`
}

export function extractPlainRedirectTarget(c: string, cwd: string): string | null {
  const m = c.match(/(?<![0-9&])>>?\s+(\S+)/)
  if (!m?.[1]) return null
  let target = m[1]
  if (target.startsWith("/dev/") || target.startsWith("&") || target.startsWith(">(")) return null
  target = expandTilde(target.replace(/^['"]|['"]$/g, ""))
  if (!target.startsWith("/")) {
    target = `${cwd}/${target}`
  }
  return target
}

/** Extract the target file path from `tee` (e.g. `| tee [-a] <file>`). */
export function extractTeeTarget(c: string, cwd: string): string | null {
  const m = c.match(/\btee\s+(?:-[a-zA-Z]\s+)*(\S+)/)
  if (!m?.[1]) return null
  let target = m[1]
  if (target.startsWith("/dev/") || target === "-") return null
  target = expandTilde(target.replace(/^['"]|['"]$/g, ""))
  if (!target.startsWith("/")) target = `${cwd}/${target}`
  return target
}

/** Extract target from `&>` or `&>>` redirects (stderr and stdout combined). */
export function extractBothRedirectTarget(c: string, cwd: string): string | null {
  const m = c.match(/&>>?\s+(\S+)/)
  if (!m?.[1]) return null
  let target = m[1]
  if (target.startsWith("/dev/") || target.startsWith("&")) return null
  target = expandTilde(target.replace(/^['"]|['"]$/g, ""))
  if (!target.startsWith("/")) target = `${cwd}/${target}`
  return target
}

/** Extract target from numbered fd redirects like `2>`, `2>>`, `1>`, etc. */
export function extractNumberedRedirectTarget(c: string, cwd: string): string | null {
  const m = c.match(/(\d)>>?\s+(\S+)/)
  if (!m?.[2]) return null
  let target = m[2]
  if (target.startsWith("/dev/") || target.startsWith("&")) return null
  target = expandTilde(target.replace(/^['"]|['"]$/g, ""))
  if (!target.startsWith("/")) target = `${cwd}/${target}`
  return target
}

// Well-known ephemeral/temp directories — writes here don't affect the project.
// /private/tmp is the canonical macOS path (/tmp symlinks to it).
// /var/folders/ is where macOS $TMPDIR resolves (per-user temp).
const SAFE_TEMP_PREFIXES = ["/tmp/", "/private/tmp/", "/var/tmp/", "/var/folders/"]

export function isSafeTempPath(target: string): boolean {
  return SAFE_TEMP_PREFIXES.some((prefix) => target.startsWith(prefix))
}

function isPrivateEmptyFile(file: Stats): boolean {
  return (
    file.isFile() &&
    file.size === 0 &&
    file.nlink === 1 &&
    file.uid === process.getuid?.() &&
    (file.mode & 0o077) === 0
  )
}

/** A single stdout redirect to a literal, preallocated report (e.g. a path from mktemp). */
async function isFreshQuotedTempReport(command: string, cwd: string): Promise<boolean> {
  const target = /^[^<>&|;()`\\#\r\n]*[ \t]>>?[ \t]*(["'])(\/[\w./ -]+)\1[ \t]*$/.exec(command)?.[2]
  const root = target && SAFE_TEMP_PREFIXES.find((prefix) => target.startsWith(prefix))
  if (!target || !root || target.split("/").includes("..")) return false
  try {
    const [file, path, tempRoot, project] = await Promise.all([
      lstat(target),
      realpath(target),
      realpath(root),
      resolveProjectIdentity(cwd),
    ])
    return (
      isPrivateEmptyFile(file) &&
      isPathWithinRoot(path, tempRoot) &&
      !isPathWithinRoot(path, project.canonicalRoot)
    )
  } catch {
    return false
  }
}

function isShellFileWrite(c: string): boolean {
  return (
    SHELL_REDIRECT_PLAIN_RE.test(c) ||
    SHELL_REDIRECT_BOTH_RE.test(c) ||
    SHELL_REDIRECT_NUMBERED_RE.test(c) ||
    SHELL_TEE_WRITE_RE.test(c) ||
    SHELL_TEE_PIPE_WRITE_RE.test(c) ||
    SHELL_PROC_SUB_WRITE_RE.test(c) ||
    SHELL_PROCESS_SUBSTITUTION_INPUT_RE.test(c) ||
    SHELL_HERESTRING_REDIRECT_RE.test(c) ||
    SHELL_HEREDOC_WRITE_RE.test(c) ||
    SHELL_BRACE_EXPANSION_WRITE_RE.test(c)
  )
}

/**
 * Check if a shell file write is only a plain redirect (not &>, N>, tee, etc.).
 */
export function isPlainRedirectOnly(c: string): boolean {
  if (SHELL_REDIRECT_BOTH_RE.test(c)) return false
  if (SHELL_REDIRECT_NUMBERED_RE.test(c)) return false
  if (SHELL_TEE_WRITE_RE.test(c)) return false
  if (SHELL_TEE_PIPE_WRITE_RE.test(c)) return false
  if (SHELL_PROC_SUB_WRITE_RE.test(c)) return false
  if (SHELL_PROCESS_SUBSTITUTION_INPUT_RE.test(c)) return false
  if (SHELL_HERESTRING_REDIRECT_RE.test(c)) return false
  if (SHELL_HEREDOC_WRITE_RE.test(c)) return false
  if (SHELL_BRACE_EXPANSION_WRITE_RE.test(c)) return false
  return SHELL_REDIRECT_PLAIN_RE.test(c)
}

function buildShellToolRules(payload: Record<string, unknown>): Rule[] {
  return [
    {
      useRawCommand: true,
      match: hasPlaywrightCliCommand,
      message: PLAYWRIGHT_DENIAL,
    },
    {
      match: (c) => GREP_CMD_RE.test(c),
      severity: "warn",
      message:
        "Tip: prefer `rg` (ripgrep) over `grep` — it's faster and respects .gitignore.\n  rg 'pattern'  |  rg -l 'pattern'  |  rg --type ts 'pattern'",
    },
    {
      match: (c) => CD_CMD_RE.test(c),
      message: CD_BANNED_MESSAGE,
    },
    {
      match: (c) => FIND_CMD_RE.test(c),
      severity: "warn",
      message:
        "Tip: prefer `fd` or the Glob tool over `find` — faster and respects .gitignore.\n  fd 'pattern'  |  fd -e ts  |  Glob tool for codebase file discovery",
    },
    {
      match: (c) => AWK_REDIRECT_RE.test(c) || AWK_TEE_INPLACE_RE.test(c),
      message:
        "Do not use `awk` to write files. It produces unreviewed changes.\n\nInstead, use the Edit tool for file modifications:\n  • Edit tool: precise old_string → new_string replacements (preferred)\n  • For data extraction, `awk '{print $1}' file` and `awk --help` are allowed.",
    },
    {
      match: (c) => PERL_FILE_READ_RE.test(c),
      message:
        "Do not use `perl` to read files from the shell. Use the Read tool or Glob tool instead.\n\nIf you need a specific slice of a file, use Read with line ranges or read the file and filter it in a later step.",
    },
    {
      match: hasSedInPlaceFlag,
      message:
        "Do not use `sed` to write or edit files. It is unreliable and produces unreviewed changes.\n\nInstead, use the Edit tool for file modifications:\n  • Edit tool: precise old_string → new_string replacements (preferred)\n  • Write tool: overwrite a file with entirely new content\n\nRead-only sed usage (e.g. `sed -n '...' file` in a pipeline) is allowed.",
    },
    {
      match: isShellFileWrite,
      message:
        "Do not use shell redirects (`>`, `>>`, `>|`, `&>`, `&>>`, `N>`, `N>>`) or `tee` to write files. These produce unreviewed, out-of-band changes.\n\nUse the Edit or Write tools instead:\n  • Write tool: create or overwrite a file with specific content\n  • Edit tool:  modify an existing file with targeted changes\n\nFor a generated report, use stdout or append once (`>>`) to the quoted literal path of an empty private file from mktemp. This works with noclobber enabled. If an inventory result is unavailable, use the workflow's read-only fallback before acting.\n\nSafe fd-to-fd redirects (`2>&1`, `>&2`) and output to `/dev/null` are still allowed.",
    },
    {
      match: isDestructiveDelete,
      message: [
        "Do not use destructive deletion commands. Files cannot be recovered.",
        "\nUse safe deletion instead:\n  • trash <path>         — moves to macOS Trash (recoverable)\n  • mv <path> ~/.Trash/  — manual fallback if trash unavailable",
        ...(skillExistsForHookPayload("delete-safely", payload)
          ? ["\nSee the /delete-safely skill for details."]
          : []),
      ].join(""),
    },
    {
      match: (c) => TOUCH_CMD_RE.test(c),
      message:
        "Do not use `touch` to create files. Use the Write tool instead.\n\nThe Write tool is tracked, reviewable, and works for both empty and populated files:\n  • Write tool: create or overwrite a file with specific content\n  • Edit tool:  modify an existing file with targeted changes",
    },
  ]
}

function buildGitRules(payload: Record<string, unknown>): Rule[] {
  const GH_ISSUE_EDIT_BODY_SENSITIVE_RE =
    /gh\s+issue\s+edit\b[\s\S]*\s--body(?:=|\s+)(["'])(?:(?!\1).)*(?:`|\$\(|<[^>]*>)(?:(?!\1).)*\1/
  const GH_ISSUE_CREATE_BODY_SENSITIVE_RE =
    /gh\s+issue\s+create\b[\s\S]*\s--body(?:=|\s+)(["'])(?:(?!\1).)*(?:`|\$\(|<[^>]*>)(?:(?!\1).)*\1/
  return [
    {
      useRawCommand: true,
      match: hasGitStashMutation,
      message: [
        "Do not use raw `git stash` mutations. Depending on the subcommand, they can rewrite the shared checkout or mutate hidden Git recovery state, including deleting a recovery entry.",
        "Check `git status --short --branch` and `git diff`. Keep unfinished edits in place.",
        ...(skillExistsForHookPayload("commit", payload)
          ? [
              "  • Use /commit for finished changes you own, with a descriptive conventional subject.",
            ]
          : [
              "  • Stage only finished changes you own and use a descriptive conventional commit subject.",
            ]),
        "  • For a classified disposable stash, use /prune-branches before `swiz stash retire <full-oid>`.",
        "  • Leave other sessions' dirty files intact and continue in the same checkout without moving, hiding, or cleaning their work",
      ].join("\n"),
    },
    {
      useRawCommand: true,
      match: isGitRestoreCommand,
      message:
        "Do not use `git restore` directly on files with existing content. It silently discards uncommitted changes without recovery.\n\nInstead:\n  • To discard changes safely, trash the file first: `trash <file>` (creates a recoverable backup), then run `git restore <file>` to restore the clean tracked revision. Run them as separate commands: this check reads the files before any part of the command runs\n  • Use the Edit tool to make targeted corrections without discarding other edits\n  • Review committed changes with `git log -1 --oneline` and `git diff HEAD` before editing.",
    },
    {
      match: (c) => /git\s+reset\s+--hard/.test(c),
      message:
        "Do not use `git reset --hard`. It can destroy uncommitted changes. Inspect `git status --short --branch`, `git log -1 --oneline` and `git diff HEAD`. Apply targeted edits to your own changes, leaving other work intact.",
    },
    {
      match: (c) => /git\s+clean(\s|$)/.test(c),
      message:
        "Do not use `git clean`. It can permanently delete untracked files. Inspect `git status --short --untracked-files=all`. Use `trash <file>` only for a specific file you own and have confirmed is disposable.",
    },
    {
      match: (c) => /git\s+checkout\s+(?:\S+\s+)?--\s+\S+/.test(c),
      message:
        "Do not use `git checkout -- <file-or-glob>` or `git checkout <ref-or-hash> -- <file-or-glob>`. They silently discard file changes.\n\nInstead:\n  • Use the Edit tool to undo specific changes in a file\n  • Read the file, identify what to revert, then apply a targeted edit",
    },
    {
      useRawCommand: true,
      match: hasGitNoVerifyFlag,
      message:
        "Do not use `--no-verify`. It bypasses pre-commit hooks and safety mechanisms.\n\nAddress the underlying issue flagged by the hooks instead of circumventing them.",
    },
    {
      useRawCommand: true,
      match: hasGitTrailerFlag,
      message:
        "Do not use `--trailer` with git. AI tools use this to inject co-authorship signatures.\n\nCreate commits without trailer attribution.",
    },
    {
      useRawCommand: true,
      match: hasUnsafeGitPushForceFlag,
      message:
        "Do not use `git push --force` or `git push -f`.\n\nInspect `git status --short --branch` and reconcile remote changes before using /push. Even `--force-with-lease` rewrites history and requires explicit authorization and a workflow that permits it.",
    },
    {
      useRawCommand: true,
      match: (c) => findGitCommitAttribution(c) === "co-author",
      message:
        "Do not include `Co-authored-by:` in commit messages.\n\nCreate commits without co-author attribution.",
    },
    {
      useRawCommand: true,
      match: (c) => findGitCommitAttribution(c) === "claude-code",
      message:
        "Do not include AI-generation signatures in commit messages.\n\nWrite the commit message without a `Generated with Claude Code` attribution.",
    },
    {
      useRawCommand: true,
      match: (c) => hasGhFlag(c, "--admin"),
      message:
        "Do not use `gh --admin`. It bypasses repository protection rules and required checks.\n\nEnsure PRs pass all required checks and obtain proper approvals.",
    },
    {
      useRawCommand: true,
      match: (c) => hasGhFlag(c, "--skip-status-check"),
      message:
        "Do not use `gh --skip-status-check`. It bypasses required CI/CD status checks.\n\nWait for every required check to pass before merging.",
    },
    {
      useRawCommand: true,
      match: (c) => GH_ISSUE_EDIT_BODY_SENSITIVE_RE.test(c),
      message:
        "Do not pass shell-sensitive issue content inline with `gh issue edit --body`.\n\nUse a body file instead:\n  gh issue edit <number> --body-file /tmp/issue-body.md\n\nInline bodies that contain backticks, `$()`, or `<...>` are fragile in shell quoting and can fail or be misinterpreted.",
    },
    {
      useRawCommand: true,
      match: (c) => GH_ISSUE_CREATE_BODY_SENSITIVE_RE.test(c),
      message:
        "Do not pass shell-sensitive issue content inline with `gh issue create --body`.\n\nWrite the body to a temp file and use --body-file instead:\n  gh issue create --title '...' --body-file /tmp/issue-body.md\n\nDelete the temp file after the call. Inline bodies that contain backticks, `$()`, or `<...>` are fragile in shell quoting and can silently truncate or misinterpret the content.",
    },
  ]
}

function buildRuntimeRules(pm: string | null, runtime: "bun" | "node", context: string): Rule[] {
  const rules: Rule[] = [
    {
      match: (c) => PYTHON_CMD_RE.test(c),
      severity: "warn",
      message:
        `Tip: prefer \`${runtime}\` over \`python\` or \`python3\` for general scripting when practical. System Python versions can vary across environments.\n\nAlternatives:\n` +
        (runtime === "bun"
          ? "  • bun script.ts       — run a TypeScript or JavaScript file\n  • bun -e 'code here'  — evaluate an inline expression"
          : "  • node script.js      — run a JavaScript file\n  • bun script.ts       — run a TypeScript file with Bun") +
        `\n\n${context}`,
    },
  ]
  if (pm === "bun") {
    rules.push({
      match: (c: string) => NODE_TS_NODE_CMD_RE.test(c),
      message:
        "Do not use `node` or `ts-node`. This project uses bun.\n\nUse the Bun runtime:\n  • bun script.ts       — run a TypeScript or JavaScript file\n  • bun -e 'code here'  — evaluate an inline expression\n\n" +
        context,
    })
  }
  return rules
}

async function buildRules(payload: Record<string, unknown>, cwd: string): Promise<Rule[]> {
  const detection = await detectPackageManagerDetails(cwd)
  const pm = detection?.packageManager ?? null
  const runtime = pm === "bun" ? "bun" : "node"
  return [
    ...buildShellToolRules(payload),
    ...buildGitRules(payload),
    ...buildRuntimeRules(pm, runtime, packagePolicyContext(detection, cwd)),
  ]
}

const SUPPORTED_BUN_REPORTERS = new Set(["dots", "junit"])
const BUN_TEST_SEGMENT_RE = new RegExp(`${SHELL_SEGMENT_BOUNDARY}\\s*bun\\s+test\\b([^|;&]*)`, "g")
const REPORTER_FLAG_RE = /(?:--reporter|-r)(?:=|\s+)(\\?['"]?)([a-z][a-z0-9-]*)\1/g

function checkBunTestReporter(command: string): SwizHookOutput | null {
  for (const segMatch of command.matchAll(BUN_TEST_SEGMENT_RE)) {
    const segment = segMatch[1] ?? ""
    const reporterMatches = [...segment.matchAll(REPORTER_FLAG_RE)]
    if (reporterMatches.length === 0) continue
    const reporter = reporterMatches[reporterMatches.length - 1]?.[2]
    if (reporter && !SUPPORTED_BUN_REPORTERS.has(reporter)) {
      const corrected = command.replace(
        /(?:--reporter|-r)(?:=|\s+)\\?['"]?[a-z][a-z0-9-]*\\?['"]?/g,
        "--reporter=dots"
      )
      return preToolUseDeny(
        `Bun only supports 'dots' and 'junit' reporters — '${reporter}' is not valid.\n\n` +
          `Use this corrected command instead:\n  ${corrected}`
      )
    }
  }
  return null
}

function buildNonCanonicalGitMessage(invocation: NonCanonicalGitInvocation): string {
  if (invocation.kind === "unsafe-environment") {
    return `Git environment override ${invocation.invocation} can replace executable or repository configuration. Remove the override and invoke Git directly; exporting it is also blocked.`
  }
  if (invocation.kind === "isolated-keyring-prefix") {
    return (
      "Inline environment prefixes hide Git from command-profile checks. For isolated public-key verification, export only GNUPGHOME and keep Git at the command boundary:\n\n" +
      "  export GNUPGHOME=/tmp/<isolated-public-keyring>\n  git verify-commit --raw <sha>\n\n" +
      "Substitute the existing isolated keyring directory and commit SHA. Keep any required -c gpg.format or -c gpg.openpgp.program options on the direct git command. Do not export executable or Git configuration overrides."
    )
  }
  const context =
    invocation.kind === "nested-shell"
      ? "Git was invoked through a nested shell."
      : "Git was invoked through a path, wrapper, environment prefix, or shell substitution."
  return (
    `${context}\n\n` +
    "Invoke Git directly as `git` followed by its subcommand at the shell command boundary. " +
    "Profile rules only accept this canonical form, so alternate invocation paths are blocked."
  )
}

type RuleEvalResult = { ok: true; warnings: string[] } | { ok: false; output: SwizHookOutput }

function evaluateRules(rules: Rule[], command: string, strippedCommand: string): RuleEvalResult {
  const warnings: string[] = []
  for (const rule of rules) {
    // Content-inspection rules (useRawCommand) see the original command so they
    // can read quoted argument bodies.  All other rules see the stripped command
    // to avoid false positives on banned tokens embedded in string literals.
    if (!rule.match(rule.useRawCommand ? command : strippedCommand)) continue

    if (rule.severity === "warn") {
      warnings.push(rule.message)
    } else {
      return { ok: false, output: preToolUseDeny(rule.message) }
    }
  }
  return { ok: true, warnings }
}

function redirectTarget(command: string, cwd: string): string | null {
  return (
    extractPlainRedirectTarget(command, cwd) ??
    extractTeeTarget(command, cwd) ??
    extractBothRedirectTarget(command, cwd) ??
    extractNumberedRedirectTarget(command, cwd)
  )
}

async function isRedirectExempt(
  command: string,
  strippedCommand: string,
  cwd: string,
  transcriptPath: string
): Promise<boolean> {
  if (!isShellFileWrite(strippedCommand)) return false
  // Quote stripping identifies shell operators but erases the destination. Use
  // the original literal only for a private, empty report outside the checkout.
  if (/>{1,2}\s*(?:""|'')(?=\s|$)/.test(strippedCommand)) {
    return await isFreshQuotedTempReport(command, cwd)
  }

  const target = redirectTarget(strippedCommand, cwd)

  // Allow any redirect form targeting well-known temp directories
  if (target && isSafeTempPath(target)) return true

  // Allow plain redirects to previously-read files (only for simple > / >>)
  if (!isPlainRedirectOnly(strippedCommand)) return false
  if (!target || !transcriptPath) return false
  const readPaths = await extractReadFilePaths(transcriptPath)
  return readPaths.has(target)
}

function swizCommandArgs(segment: string): string[] | null {
  const tokens = tokenizeShellSegment(segment)
  let index = 0
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] ?? "")) index++
  if (tokens[index] === "command") index++

  if (tokens[index] === "swiz") return tokens.slice(index + 1)
  if (tokens[index] !== "bun") return null

  index++
  if (tokens[index] === "run") index++
  const entrypoint = tokens[index]
  if (!entrypoint || (entrypoint !== "index.ts" && !entrypoint.endsWith("/index.ts"))) return null
  return tokens.slice(index + 1)
}

export function hasSwizStashRetirement(command: string): boolean {
  return splitShellSegments(command).some((segment) => {
    const args = swizCommandArgs(segment)
    return args?.[0] === "stash" && args[1] === "retire"
  })
}

async function requirePruneBranchesForStashRetirement(
  command: string,
  payload: Record<string, unknown>,
  cwd: string
): Promise<SwizHookOutput | null> {
  if (!hasSwizStashRetirement(command)) return null

  const skillName = "prune-branches"
  const skillRef = formatSkillReferenceForAgent(skillName)
  try {
    const { recencyOptions, windowText } = await resolveSkillRecencyOptions(cwd)
    const invoked = await getRecentlyInvokedSkillsForCurrentSession(payload, recencyOptions)
    if (invoked.includes(skillName)) return null
    return preToolUseDeny(
      `BLOCKED: \`swiz stash retire\` permanently removes one recovery entry and requires the ${skillRef} workflow.\n\n` +
        `Invoke ${skillRef}, classify the stash by immutable OID, then retry. ` +
        `Skills used recently (${windowText}): ${invoked.length > 0 ? invoked.map((skill) => `/${skill}`).join(", ") : "(none)"}.`
    )
  } catch {
    return preToolUseDeny(
      `BLOCKED: unable to verify that the ${skillRef} workflow is active. ` +
        `Invoke ${skillRef}, then retry \`swiz stash retire <full-oid>\`.`
    )
  }
}

export const isGitRestoreCommand = (command: string): boolean =>
  splitShellSegments(command).some(
    (segment) => parseGitInvocationTokens(segment)?.subcommand === "restore"
  ) || /git\s+restore(\s|$)/.test(stripQuotedShellStrings(command))

export async function isEmptyOrNonExistentFile(filePath: string): Promise<boolean> {
  try {
    const s = await stat(filePath)
    if (!s.isFile()) return false
    return s.size === 0
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code
    return code === "ENOENT" || code === "ENOTDIR"
  }
}

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-c",
  "--work-tree",
  "--git-dir",
  "--namespace",
  "--config-env",
])

const RESTORE_VALUE_FLAGS = new Set([
  "--source",
  "-s",
  "--pathspec-from-file",
  "--conflict",
  "--unified",
  "--inter-hunk-context",
])
const RESTORE_SWITCH_FLAGS = new Set([
  "--patch",
  "--ours",
  "--theirs",
  "--merge",
  "--quiet",
  "--progress",
  "--no-progress",
  "--ignore-unmerged",
  "--overlay",
  "--no-overlay",
  "--ignore-skip-worktree-bits",
  "--pathspec-file-nul",
  "--recurse-submodules",
  "--no-recurse-submodules",
])

interface RestoreLocations {
  staged: boolean
  worktree: boolean
}

function restoreShortFlags(token: string, locations: RestoreLocations): number | null {
  for (let index = 1; index < token.length; index++) {
    const flag = token[index]
    if (flag === "S") locations.staged = true
    else if (flag === "W") locations.worktree = true
    else if (flag === "s" || flag === "U") return index === token.length - 1 ? 1 : 0
    else if (!"pqm".includes(flag ?? "")) return null
  }
  return 0
}

function applyRestoreLongFlag(arg: string, locations: RestoreLocations): "next" | "ok" | "invalid" {
  if (arg === "--staged") {
    locations.staged = true
    return "ok"
  }
  if (arg === "--no-staged") {
    locations.staged = false
    return "ok"
  }
  if (arg === "--worktree") {
    locations.worktree = true
    return "ok"
  }
  if (arg === "--no-worktree") {
    locations.worktree = false
    return "ok"
  }
  const name = arg.split("=")[0]!
  if (RESTORE_VALUE_FLAGS.has(name)) return arg.includes("=") ? "ok" : "next"
  return RESTORE_SWITCH_FLAGS.has(arg) ? "ok" : "invalid"
}

function consumeRestoreFlag(
  arg: string,
  locations: RestoreLocations
): { valid: boolean; consumeNext: boolean } {
  if (arg.startsWith("--")) {
    const outcome = applyRestoreLongFlag(arg, locations)
    return { valid: outcome !== "invalid", consumeNext: outcome === "next" }
  }
  const consumed = restoreShortFlags(arg, locations)
  return { valid: consumed !== null, consumeNext: consumed === 1 }
}

function isIndexOnlyRestore(args: string[]): boolean {
  const locations: RestoreLocations = { staged: false, worktree: false }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--") break
    if (!arg.startsWith("-")) continue
    const result = consumeRestoreFlag(arg, locations)
    if (!result.valid) return false
    if (result.consumeNext) index++
  }
  return locations.staged && !locations.worktree
}

export interface GitRestoreExtraction {
  isGitRestore: boolean
  targets: string[]
  segmentCwd: string
  hasDynamicTarget: boolean
  indexOnly: boolean
}

function skipCommandPrefixes(tokens: string[]): number {
  let i = 0
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i] ?? "")) {
    i++
  }
  while (
    i < tokens.length &&
    (tokens[i] === "command" ||
      tokens[i] === "noglob" ||
      tokens[i] === "builtin" ||
      tokens[i] === "exec")
  ) {
    i++
  }
  return i
}

function skipGitGlobalOptions(
  tokens: string[],
  startIndex: number,
  baseCwd: string
): { index: number; segmentCwd: string } {
  let i = startIndex
  let segmentCwd = baseCwd

  while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) {
    const opt = tokens[i] ?? ""
    if (opt === "-C") {
      i++
      if (i < tokens.length) segmentCwd = resolve(segmentCwd, tokens[i]!)
    } else if (opt.startsWith("-C") && opt.length > 2) {
      segmentCwd = resolve(segmentCwd, opt.slice(2))
    } else if (GIT_GLOBAL_VALUE_FLAGS.has(opt)) {
      i++
    }
    i++
  }

  return { index: i, segmentCwd }
}

function collectRestoreTargetPaths(
  tokens: string[],
  startIndex: number
): { targets: string[]; hasDynamicTarget: boolean } {
  let i = startIndex
  const targets: string[] = []
  let inOptions = true

  while (i < tokens.length) {
    const token = tokens[i]!
    if (inOptions && token === "--") {
      inOptions = false
      i++
      continue
    }

    if (inOptions && token.startsWith("-")) {
      if (token === "--pathspec-from-file" || token.startsWith("--pathspec-from-file=")) {
        return { targets: [], hasDynamicTarget: true }
      }
      if (RESTORE_VALUE_FLAGS.has(token)) {
        i++
      }
      i++
      continue
    }

    targets.push(token)
    i++
  }

  return { targets, hasDynamicTarget: false }
}

export function extractGitRestoreTargets(segment: string, baseCwd: string): GitRestoreExtraction {
  const tokens = tokenizeShellSegment(segment)
  const cmdIndex = skipCommandPrefixes(tokens)

  if (tokens[cmdIndex] !== "git") {
    const hasRestore = tokens.some(
      (t, idx) => t === "restore" && idx > 0 && tokens[idx - 1] === "git"
    )
    return {
      isGitRestore: hasRestore,
      targets: [],
      segmentCwd: baseCwd,
      hasDynamicTarget: hasRestore,
      indexOnly: false,
    }
  }

  const { index: subcmdIndex, segmentCwd } = skipGitGlobalOptions(tokens, cmdIndex + 1, baseCwd)

  if (tokens[subcmdIndex] !== "restore") {
    return {
      isGitRestore: false,
      targets: [],
      segmentCwd,
      hasDynamicTarget: false,
      indexOnly: false,
    }
  }

  const { targets, hasDynamicTarget } = collectRestoreTargetPaths(tokens, subcmdIndex + 1)
  const uncertainSyntax = ["$", "`", "#", "*", "?", "["].some((char) => segment.includes(char))

  return {
    isGitRestore: true,
    targets,
    segmentCwd,
    hasDynamicTarget: hasDynamicTarget || uncertainSyntax,
    indexOnly: !uncertainSyntax && isIndexOnlyRestore(tokens.slice(subcmdIndex + 1)),
  }
}

export async function isPermittedGitRestore(command: string, cwd: string): Promise<boolean> {
  const segments = splitShellSegments(command)
  let foundAnyRestore = false

  for (const segment of segments) {
    if (!isGitRestoreCommand(segment)) {
      continue
    }

    const extraction = extractGitRestoreTargets(segment, cwd)
    if (!extraction.isGitRestore) {
      return false
    }

    foundAnyRestore = true

    if (!(await isPermittedRestoreExtraction(extraction))) return false
  }

  return foundAnyRestore
}

async function isPermittedRestoreExtraction(extraction: GitRestoreExtraction): Promise<boolean> {
  if (extraction.indexOnly && (extraction.targets.length > 0 || extraction.hasDynamicTarget))
    return true
  if (extraction.hasDynamicTarget || extraction.targets.length === 0) return false
  for (const target of extraction.targets) {
    if (!(await isEmptyOrNonExistentFile(resolve(extraction.segmentCwd, target)))) return false
  }
  return true
}

function parseHookInput(input: Record<string, any>): {
  command: string
  transcriptPath: string
  cwd: string
} {
  return {
    command: input.tool_input?.cmd ?? input.tool_input?.command ?? "",
    transcriptPath: (input?.transcript_path as string) ?? "",
    cwd: resolveShellCwd(input).cwd,
  }
}

function commandRulesOutput(
  rules: Rule[],
  command: string,
  strippedCommand: string
): SwizHookOutput | null {
  const reporterBlock = checkBunTestReporter(command)
  if (reporterBlock) return reporterBlock

  const ruleResult = evaluateRules(rules, command, strippedCommand)
  if (!ruleResult.ok) return ruleResult.output

  const nonCanonicalGit = findNonCanonicalGitInvocation(command)
  if (nonCanonicalGit) return preToolUseDeny(buildNonCanonicalGitMessage(nonCanonicalGit))
  if (ruleResult.warnings.length > 0) return preToolUseAllow(ruleResult.warnings.join("\n\n"))
  return null
}

function codexExecBrowserCliOutput(input: Record<string, any>): SwizHookOutput | null {
  const toolName = input.tool_name ?? ""
  if (isBannedBrowserTool(toolName)) return preToolUseDeny(BROWSER_TOOL_DENIAL)
  if (!CODEX_EXEC_TOOLS.has(toolName)) return null
  const code = input.tool_input?.code ?? input.tool_input?.input
  if (typeof code !== "string") return {}
  if (extractCodexToolCalls(code).some(isBannedBrowserTool)) {
    return preToolUseDeny(BROWSER_TOOL_DENIAL)
  }
  if (extractCodexExecCommands(code).some(hasPlaywrightCliCommand)) {
    return preToolUseDeny(PLAYWRIGHT_DENIAL)
  }
  return {}
}

export async function evaluatePretooluseBannedCommands(input: unknown): Promise<SwizHookOutput> {
  const parsed = toolHookInputSchema.parse(input)
  const codexOutput = codexExecBrowserCliOutput(parsed)
  if (codexOutput) return codexOutput
  if (!isShellTool(parsed.tool_name ?? "")) return {}
  const { command, transcriptPath, cwd } = parseHookInput(parsed as Record<string, any>)
  const RULES = await buildRules(parsed as Record<string, unknown>, cwd)
  const strippedCommand = stripQuotedShellStrings(command, { preserveQuotePairs: true })

  const stashRetirementBlock = await requirePruneBranchesForStashRetirement(
    command,
    parsed as Record<string, unknown>,
    cwd
  )
  if (stashRetirementBlock) return stashRetirementBlock

  if (CD_CMD_RE.test(strippedCommand)) {
    return preToolUseDeny(buildCdDenyMessage(cwd))
  }

  const isRedirectExempted = await isRedirectExempt(command, strippedCommand, cwd, transcriptPath)
  const isRestoreExempt =
    isGitRestoreCommand(command) && (await isPermittedGitRestore(command, cwd))

  const effectiveRules = RULES.filter((r) => {
    if (r.match === isShellFileWrite && isRedirectExempted) return false
    if (r.match === isGitRestoreCommand && isRestoreExempt) return false
    return true
  })

  const output = commandRulesOutput(effectiveRules, command, strippedCommand)
  if (output) return output

  if (isRestoreExempt) {
    const indexOnly = splitShellSegments(command)
      .filter(isGitRestoreCommand)
      .every((segment) => extractGitRestoreTargets(segment, cwd).indexOnly)
    if (indexOnly) {
      return preToolUseAllow(
        "Index-only git restore updates the staging area and leaves working-tree files unchanged."
      )
    }
    return preToolUseAllow(
      "Target file is empty or non-existent; safe to restore.\n\n" +
        "Note: Trashing an existing file with `trash <file>` before `git restore` is the safe, recommended pattern to restore tracked files while keeping a recoverable backup."
    )
  }

  return {}
}

const pretooluseBannedCommands: SwizToolHook = {
  name: "pretooluse-banned-commands",
  event: "preToolUse",
  timeout: 5,
  run(input) {
    return evaluatePretooluseBannedCommands(input)
  },
}

export default pretooluseBannedCommands

if (import.meta.main) {
  await runSwizHookAsMain(pretooluseBannedCommands)
}
