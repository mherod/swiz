#!/usr/bin/env bun
/**
 * Prefer commit-backed closure. Allow a single completed close with inspectable evidence.
 *
 * Dual-mode: exports a SwizShellHook for inline dispatch and remains
 * executable as a standalone script for backwards compatibility and testing.
 */

import {
  preToolUseAllow,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizShellHook,
} from "../src/SwizHook.ts"
import type { ShellHookInput } from "../src/schemas.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import { invokesIssueClose } from "../src/utils/github-issue-filing.ts"
import {
  LITERAL_SHELL_WORD_RE,
  splitShellSegments,
  tokenizeShellSegmentWithSpans,
} from "../src/utils/shell-patterns.ts"

/** Exclude hex digits embedded in a path, hostname or issue number. */
const COMMIT_RE = /(?<![\w./@#$=-])[a-f0-9]{7,40}(?![\w/-]|\.\w)/i
const GITHUB_LINK_RE =
  /(?<![\w./=])https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:commit\/[a-f0-9]{7,40}|(?:pull|issues)\/[1-9]\d*)(?![\w-]|\.\w)/i

const CLOSE_OPTIONS = new Map([
  ["--reason", "reason"],
  ["--comment", "comment"],
  ["-c", "comment"],
  ["--repo", "repo"],
  ["-R", "repo"],
])

/** Consume each option once, so a later flag cannot override inspected evidence. */
function completionComment(args: string[]): string | undefined {
  if (!/^[1-9]\d*$/.test(args[0] ?? "")) return
  const flags = new Map<string, string>()
  for (let index = 1; index < args.length; index++) {
    const [flag, ...parts] = args[index]!.split("=")
    const key = CLOSE_OPTIONS.get(flag!)
    const value = parts.length ? parts.join("=") : args[++index]
    if (!key || !value || flags.has(key)) return
    flags.set(key, value)
  }
  return flags.get("reason") === "completed" ? flags.get("comment") : undefined
}

/** Check raw words for shell syntax before inspecting the actual, unquoted comment. */
function hasCompletionEvidence(command: string): boolean {
  if (splitShellSegments(command)[0] !== command) return false
  const spans = tokenizeShellSegmentWithSpans(command)
  for (const { start, end } of spans) {
    const raw = command.slice(start, end)
    if (raw.startsWith("#") || !LITERAL_SHELL_WORD_RE.test(raw)) return false
  }
  const words = spans.map(({ value }) => value)
  if (words[0] !== "gh" || words[1] !== "issue" || words[2] !== "close") return false
  const comment = completionComment(words.slice(3))
  return !!comment && (COMMIT_RE.test(comment) || GITHUB_LINK_RE.test(comment))
}

function evaluate(input: ShellHookInput) {
  if (!isShellTool(input.tool_name ?? "")) return {}

  const command = (input.tool_input?.command ?? "").trim()
  if (!invokesIssueClose(command)) {
    return preToolUseAllow("Continue in commit-backed issue-closure mode.")
  }
  if (hasCompletionEvidence(command)) {
    return preToolUseAllow("Completed closure includes explicit delivery evidence.")
  }
  return preToolUseDeny(
    [
      "Use Fixes #123 in the commit that delivers the change.",
      "",
      "For an already delivered fix or a proven duplicate, run one command on its own.",
      '  gh issue close <N> --reason completed --comment "Delivered by <sha>: <criterion → evidence>"',
      "Cite a 7–40 character commit SHA or a GitHub commit, pull request or issue URL directly in the comment.",
    ].join("\n")
  )
}

const pretoolusNoIssueClose: SwizShellHook = {
  name: "pretooluse-no-issue-close",
  event: "preToolUse",
  matcher: "Bash",
  timeout: 5,

  run(input) {
    return evaluate(input as ShellHookInput)
  },
}

export default pretoolusNoIssueClose

// ─── Standalone execution (file-based dispatch / manual testing) ────────────
if (import.meta.main) await runSwizHookAsMain(pretoolusNoIssueClose)
