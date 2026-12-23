#!/usr/bin/env bun

// PreToolUse hook: Block follow-up work when the assistant dismisses warnings,
// errors, or issues as "pre-existing" or "unrelated" without proving that claim
// from the transcript.
//
// Detects patterns such as:
//   - "pre-existing", "pre existing", "existed before"
//   - "unrelated to this refactor/change/PR"
//   - "only the pre-existing ... remains"
//   - "not introduced by this change"
//   - "an existing issue/bug" (dodges "pre-" prefix)
//   - "already broken/failing" (extends "already present/there")
//   - "I didn't cause/introduce/break this"
//   - "nothing to do with my changes"
//
// Correlates claims with the most recent lint/test/typecheck/build run. Claude Code
// records a tool result as a block inside a user message, tied to its call by
// tool_use_id, so results are matched to calls by id. Only the output of such a run
// counts: file reads and searches often contain the word "error".
//
// The gate clears when the transcript shows one of these finishing successfully:
//   - A fix (file-modifying tool call after the claim)
//   - A scoped verification run (e.g. lint on specific files)
//   - Baseline evidence (e.g. git log or git blame), before or after the claim
//
// Every remedy the message offers must stay possible while the gate is closed: checks
// and history commands are exempt, and so are edits to files that the output names.

import { basename } from "node:path"
import { detectCurrentAgentFromHookPayload } from "../src/agent-paths.ts"
import { isSubagentSession } from "../src/dispatch/subagent-detect.ts"
import { isGitRepo } from "../src/git-helpers.ts"
import { isHookDenialResult } from "../src/infractions.ts"
import { isGitRepoForHookPayload } from "../src/repository-capability.ts"
import type { SwizHookOutput, SwizToolHook } from "../src/SwizHook.ts"
import { preToolUseAllow, preToolUseDeny, runSwizHookAsMain } from "../src/SwizHook.ts"
import { toolHookInputSchema } from "../src/schemas.ts"
import { isCodeChangeTool, isShellTool } from "../src/tool-matchers.ts"
import { stripQuotedText } from "../src/transcript-extract.ts"
import { getTranscriptSummary } from "../src/transcript-summary.ts"
import { extractTextFromUnknownContent } from "../src/transcript-utils.ts"
import { streamJsonlLines } from "../src/utils/jsonl.ts"
import {
  GIT_GLOBAL_OPTS,
  shellSegmentCommandRe,
  stripQuotedShellStrings,
} from "../src/utils/shell-patterns.ts"
import { stripAnsi } from "../src/utils/transcript.ts"
import { classifyCommand } from "./pretooluse-repeated-lint-test.ts"

// ── Dismissal patterns ──────────────────────────────────────────────────────

const DISMISSAL_PATTERNS: RegExp[] = [
  /\bpre[- ]existing\b/i,
  /\bexisted before\b/i,
  /\bunrelated to (?:this |the )?(?:refactor|change|PR|commit|work|update)\b/i,
  /\bnot introduced by\b/i,
  /\bnot caused by\b/i,
  /\bno new (?:errors?|warnings?|issues?|failures?)\b/i,
  /\balready (?:present|there|existed|existing|broken|failing)\b/i,
  /\boutside (?:the )?(?:scope|change set)\b/i,
  /\bnot from (?:this |our |my )?(?:change|commit|refactor|work)\b/i,
  /\bpredates? (?:this |the |our |my )?(?:change|commit|refactor|work|PR)\b/i,
  // "an existing issue" / "this existing bug" — dodges "pre-existing" without the prefix
  /\b(?:an? )?existing (?:issue|error|warning|problem|bug|failure|defect)\b/i,
  // "I didn't cause/introduce/break this" — first-person authorship denial
  /\bi (?:didn't|did not|haven't|have not) (?:write|cause|introduce|create|break|add|touch) (?:this|that|it)\b/i,
  // "nothing to do with my changes" — alternate phrasing of "unrelated to"
  /\bnothing to do with (?:my|our|the|this|these) (?:change|work|edit|update|commit|fix|changes|edits|updates)\b/i,
]

// ── Diagnostic output detection ─────────────────────────────────────────────

/** Deliberately loose: decides which commands stay allowed while the gate is closed. */
const DIAGNOSTIC_COMMAND_RE = /\b(?:lint|eslint|biome|typecheck|tsc|test|build|check)\b/i

/** Checkers run by name. `classifyCommand` covers package scripts and test runners. */
const DIRECT_CHECKER_RE = shellSegmentCommandRe(
  String.raw`(?:(?:bunx|npx|yarn|pnpm(?:\s+exec)?)\s+)?(?:eslint|biome|oxlint|tsc)\b`
)

/** Skips flags, file names and code: "--error-on-warnings", "error-pages.mdx", "new Error(". */
const PROBLEM_RE =
  /(?<![\w./-])(?:errors?|warnings?|fail(?:s|ed|ures?)?)(?![\w/(-]|\.\w)|ERR!|[✖✗]/i

/** Counts that report success, such as "0 fail", "no errors", "failed: 0" or "# fail 0". */
const CLEAN_COUNT_RE =
  /\b(?:0|no|zero)\s+(?:\w+\s+)?(?:errors?|warnings?|fail(?:s|ed|ures?)?)\b|\b(?:errors?|warnings?|fail(?:s|ed|ures?)?)(?:\s*[:=]\s*|\s+)0(?=\s*(?:$|[,;)]))/gi

/**
 * Lines that name a problem without reporting one: passing tests, added lines in a diff, and
 * the tip that Vite prints after every build with a large chunk.
 */
const HARMLESS_LINE_RE = /^\s*(?:\(pass\)|[✓✔+]|PASS\b)|\bchunkSizeWarningLimit\b/

/** A check sent to the background has not reported yet, so its result says nothing. */
const BACKGROUND_RESULT_RE = /^Command\b[^\n]*\bbackground/i

// ── Proof / clearing patterns ───────────────────────────────────────────────

const SCOPED_VERIFICATION_RE =
  /\b(?:lint|eslint|biome|typecheck|tsc|test|check)\b.*(?:--(?:filter|only|file|include)|\.(?:ts|tsx|js|jsx)\b)/i

const BASELINE_EVIDENCE_RE = new RegExp(
  String.raw`\b(?:git\s+${GIT_GLOBAL_OPTS}(?:diff|log|show|blame|stash)|baseline|before (?:this |the )?change|prior to|main branch)\b`,
  "i"
)

// ── Transcript scanning ─────────────────────────────────────────────────────

/** A tool call that can change the gate once its result arrives. */
interface PendingCall {
  /** Runs lint, tests, a typecheck or a build. */
  isCheck: boolean
  /** Edits a file, or checks named files only. */
  isFix: boolean
  /** Reads history that can show where a problem came from. */
  isBaseline: boolean
}

interface ScanState {
  /** Output of the latest check while it still shows problems; empty once a check is clean. */
  problemOutput: string
  /** Whether the assistant has dismissed those problems. */
  dismissed: boolean
  /** Whether the transcript backs the claim up, or shows a fix after it. */
  proven: boolean
  pending: Map<string, PendingCall>
}

function problemLines(output: string): string[] {
  return stripAnsi(output)
    .split("\n")
    .filter(
      (line) => !HARMLESS_LINE_RE.test(line) && PROBLEM_RE.test(line.replace(CLEAN_COUNT_RE, ""))
    )
}

/** Quoted text is discussion of a dismissal, not a dismissal. */
function claimsDismissal(text: string): boolean {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .split("\n")
    .some((line) => {
      const said = stripQuotedText(line)
      return DISMISSAL_PATTERNS.some((re) => re.test(said))
    })
}

function classifyCall(toolName: string, command: string): PendingCall | null {
  if (isCodeChangeTool(toolName)) return { isCheck: false, isFix: true, isBaseline: false }
  if (!isShellTool(toolName)) return null
  const call = {
    isCheck: classifyCommand(command) !== null || DIRECT_CHECKER_RE.test(command),
    isFix: SCOPED_VERIFICATION_RE.test(command),
    isBaseline: BASELINE_EVIDENCE_RE.test(command),
  }
  return call.isCheck || call.isFix || call.isBaseline ? call : null
}

function startOver(state: ScanState, problemOutput: string): void {
  state.problemOutput = problemOutput
  state.dismissed = false
  state.proven = false
}

function applyCheckResult(state: ScanState, text: string, failed: boolean): void {
  if (BACKGROUND_RESULT_RE.test(text)) return
  if (problemLines(text).length > 0) startOver(state, text)
  else if (!failed) startOver(state, "")
}

function applyToolResult(state: ScanState, block: Record<string, any>): void {
  const id = String(block.tool_use_id ?? "")
  const call = state.pending.get(id)
  if (!call) return
  state.pending.delete(id)

  const text = extractTextFromUnknownContent(block.content)
  const failed = block.is_error === true
  // A call that a hook refused never ran, so it is neither a check nor evidence.
  if (isHookDenialResult(failed, text)) return
  if (call.isCheck) applyCheckResult(state, text, failed)
  else if (!failed && (call.isBaseline || (call.isFix && state.dismissed))) state.proven = true
}

function applyAssistantText(state: ScanState, text: string): void {
  if (state.problemOutput && !state.proven && claimsDismissal(text)) state.dismissed = true
}

function applyToolCall(state: ScanState, block: Record<string, any>): void {
  const call = classifyCall(String(block.name ?? ""), String(block.input?.command ?? ""))
  if (call) state.pending.set(String(block.id ?? ""), call)
}

function entryBlocks(entry: Record<string, any>): Record<string, any>[] {
  const content = entry?.message?.content
  if (typeof content === "string") return [{ type: "text", text: content }]
  if (!Array.isArray(content)) return []
  return content.filter((block) => block !== null && typeof block === "object")
}

function applyEntry(state: ScanState, entry: Record<string, any>): void {
  for (const block of entryBlocks(entry)) {
    const kind = `${entry.type}:${block.type}`
    if (kind === "assistant:text") applyAssistantText(state, String(block.text ?? ""))
    else if (kind === "assistant:tool_use") applyToolCall(state, block)
    else if (kind === "user:tool_result") applyToolResult(state, block)
  }
}

type TranscriptLines = Iterable<string> | AsyncIterable<string>

async function scanTranscript(lines: TranscriptLines): Promise<ScanState | null> {
  const state: ScanState = {
    problemOutput: "",
    dismissed: false,
    proven: false,
    pending: new Map(),
  }

  let hasLines = false
  for await (const line of lines) {
    if (!line.trim()) continue
    hasLines = true
    if (!line.includes('"assistant"') && !line.includes('"tool_result"')) continue
    let entry: Record<string, any>
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    applyEntry(state, entry)
  }

  return hasLines ? state : null
}

// ── Main ────────────────────────────────────────────────────────────────────

function isExemptShellCommand(command: string): boolean {
  // Strip quoted argument values before checking diagnostic patterns.
  // This prevents false exemptions when arguments (e.g. --evidence "tests pass") contain
  // diagnostic keywords like "test", "check", etc.
  const unquoted = stripQuotedShellStrings(command, { stripBackticks: true })
  if (DIAGNOSTIC_COMMAND_RE.test(unquoted)) return true
  // Scoped verification and baseline evidence need the full command to match flags/paths
  if (SCOPED_VERIFICATION_RE.test(command)) return true
  return BASELINE_EVIDENCE_RE.test(command)
}

function shouldSkipTool(toolName: string, toolInput: Record<string, any>): boolean {
  if (!isShellTool(toolName) && !isCodeChangeTool(toolName)) return true
  return isShellTool(toolName) && isExemptShellCommand(String(toolInput?.command ?? ""))
}

/** Fixing a reported file is the first remedy the message offers, so the gate must allow it. */
function editsReportedFile(
  toolName: string,
  toolInput: Record<string, any>,
  problemOutput: string
): boolean {
  if (!isCodeChangeTool(toolName)) return false
  const fileName = basename(String(toolInput?.file_path ?? toolInput?.path ?? ""))
  return fileName !== "" && stripAnsi(problemOutput).includes(fileName)
}

function getAllTranscriptLines(
  raw: Record<string, any>,
  transcriptPath: string
): Promise<TranscriptLines> {
  // Read full transcript (not just session lines) so cross-session dismissals are detected.
  // Fall back to session lines from the summary if transcript_path is unavailable.
  if (transcriptPath) return Promise.resolve(streamJsonlLines(transcriptPath))
  const summary = getTranscriptSummary(raw)
  return Promise.resolve(summary?.sessionLines ?? [])
}

export interface PreexistingDismissalRuntime {
  isGitRepo(cwd: string): Promise<boolean>
  readTranscriptLines(raw: Record<string, any>, transcriptPath: string): Promise<TranscriptLines>
}

export interface PreexistingDismissalOptions {
  /** Override repository and transcript boundaries for deterministic evaluation. */
  runtime?: Partial<PreexistingDismissalRuntime>
}

const defaultRuntime: PreexistingDismissalRuntime = {
  isGitRepo,
  readTranscriptLines: getAllTranscriptLines,
}

function buildBlockMessage(state: ScanState): string {
  const snippet = problemLines(state.problemOutput)
    .slice(0, 5)
    .map((line) => line.slice(0, 300))
    .join("\n")
  return (
    `BLOCKED: You are dismissing diagnostic ownership instead of resolving it.\n\n` +
    `The most recent diagnostic output still shows issues:\n` +
    `\`\`\`\n${snippet}\n\`\`\`\n\n` +
    `Do the work now. Acceptable next actions:\n` +
    `  1. Fix the reported issues. You can edit any file named in that output now\n` +
    `  2. Run the check again, on only the changed files if possible\n` +
    `  3. Show where the problem came from, e.g. git log, git blame or git diff\n` +
    `     for the file it reports\n\n` +
    `Other edits and commands stay blocked until one of these succeeds.\n` +
    `Do not rephrase the dismissal. Own the diagnostic evidence and move the work forward.`
  )
}

function resolveAllowReason(state: ScanState): string | null {
  if (state.proven) return "Diagnostic ownership cleared via evidence"
  if (state.dismissed) return null
  return "Continue in diagnostic-ownership mode: fix or prove diagnostic claims."
}

function decide(
  state: ScanState,
  toolName: string,
  toolInput: Record<string, any>
): SwizHookOutput {
  const allowReason = resolveAllowReason(state)
  if (allowReason) return preToolUseAllow(allowReason)
  if (editsReportedFile(toolName, toolInput, state.problemOutput)) {
    return preToolUseAllow("Fix the reported issue in this file.")
  }
  return preToolUseDeny(buildBlockMessage(state))
}

async function resolveTranscriptContext(
  raw: Record<string, any>,
  input: ReturnType<typeof toolHookInputSchema.parse>,
  runtime: PreexistingDismissalRuntime
): Promise<TranscriptLines | null> {
  // A subagent's payload names its parent's transcript, which never shows the subagent's work.
  if (isSubagentSession(raw)) return null
  const cwd = input.cwd ?? process.cwd()
  if (!(await isGitRepoForHookPayload(raw, cwd, runtime.isGitRepo))) return null
  const toolName = input.tool_name ?? ""
  if (shouldSkipTool(toolName, input.tool_input ?? {})) return null
  return await runtime.readTranscriptLines(raw, input.transcript_path ?? "")
}

export async function evaluatePretooluseBlockPreexistingDismissals(
  input: unknown,
  options: PreexistingDismissalOptions = {}
): Promise<SwizHookOutput> {
  // This scanner consumes Claude assistant and user records. Codex records
  // cannot affect its state; reading its complete history only delays dispatch.
  if (detectCurrentAgentFromHookPayload(input as object)?.id === "codex")
    return preToolUseAllow("Continue in diagnostic-ownership mode: fix or prove diagnostic claims.")
  const runtime = { ...defaultRuntime, ...options.runtime }
  const raw = input as Record<string, any>
  const parsed = toolHookInputSchema.parse(raw)

  const lines = await resolveTranscriptContext(raw, parsed, runtime)
  if (!lines) return {}

  let state: ScanState | null
  try {
    state = await scanTranscript(lines)
  } catch {
    return {}
  }
  return state ? decide(state, parsed.tool_name ?? "", parsed.tool_input ?? {}) : {}
}

const pretooluseBlockPreexistingDismissals: SwizToolHook = {
  name: "pretooluse-block-preexisting-dismissals",
  event: "preToolUse",
  timeout: 5,

  run(input) {
    return evaluatePretooluseBlockPreexistingDismissals(input)
  },
}

export default pretooluseBlockPreexistingDismissals

if (import.meta.main) {
  await runSwizHookAsMain(pretooluseBlockPreexistingDismissals)
}
