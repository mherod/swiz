// ─── Transcript summary parser ──────────────────────────────────────────────
//
// Single-pass parser that extracts derived facts from a transcript JSONL file.
// dispatch.ts computes this once per cycle and injects it into hook payloads
// as `_transcriptSummary`. Extracted from hooks/hook-utils.ts (issue #84).

import { normalizeCommand } from "./command-utils.ts"
import { extractSkillNameFromSkillQuery, extractSkillQueryNames } from "./skill-query-usage.ts"
import {
  extractPathValuesFromToolInput,
  extractSkillNameFromCommandTag,
  extractSkillNameFromSlashPrompt,
  extractSkillNameFromToolInput,
  extractSkillNamesFromCodexExecCode,
  extractSkillNamesFromPathValues,
  extractSkillNamesFromShellSkillUsageCommand,
  extractSkillNamesFromUserText,
  stripUserQueryWrapper,
} from "./skill-usage.ts"
import { measureSynchronousWork } from "./synchronous-work-timing.ts"
import {
  extractFileEditTargetPaths,
  getFileReadTargets,
  isFileEditTool,
  isShellTool,
  isTaskTool,
  READ_TOOLS,
} from "./tool-matchers.ts"
import { readJsonlTailText, splitJsonlLines, tryParseJsonLine } from "./utils/jsonl.ts"
import { gitSubcommandRe } from "./utils/shell-patterns.ts"
import {
  mayContainTranscriptToolCall,
  mayContainTranscriptUsage,
} from "./utils/transcript-prefilter.ts"

/**
 * Session scope classification based on change magnitude and type.
 * Used for governance decisions: what strictness applies to this session?
 */
export type SessionScope = "docs-only" | "trivial" | "small-fix" | "large"

/**
 * Pre-parsed transcript summary injected by dispatch.ts into hook payloads.
 * Hooks should prefer consuming this over re-reading transcript_path.
 */
export interface TranscriptSummary {
  /** Every tool name called by the assistant, in order. */
  toolNames: string[]
  /** Total number of tool_use blocks (same as toolNames.length). */
  toolCallCount: number
  /** Normalized shell commands from Bash/Shell tool calls. */
  bashCommands: string[]
  /** Skill names invoked through native tools, direct reads, or explicit user attachments. */
  skillInvocations: string[]
  /** Target file paths read by the assistant during the current session. */
  readFiles: string[]
  /** Target file paths written or edited by the assistant during the current session. */
  writtenFiles: string[]
  /** Whether any Bash tool call contains `git push`. */
  hasGitPush: boolean
  /**
   * Raw JSONL lines from the current session only (post-compaction boundary).
   * Mirrors the output of readSessionLines() from hook-utils.ts.
   * Hooks should use this field rather than reading the transcript again.
   */
  sessionLines: string[]
  /** Milliseconds elapsed from first to last message in session (0 if single message). */
  sessionDurationMs: number
  /** Count of successful test/build runs detected from bash output patterns. */
  successfulTestRuns: number
  /** ISO timestamp of last successful verification (test/lint/typecheck) or null. */
  lastVerificationTime: string | null
  /** Session scope classification for governance decision-making. */
  sessionScope: SessionScope
}

const dispatchSessionLines = new Map<string, string[]>()

export function registerDispatchSessionLines(key: string, sessionLines: string[]): void {
  dispatchSessionLines.set(key, sessionLines)
}

export function releaseDispatchSessionLines(key: string): void {
  dispatchSessionLines.delete(key)
}

export function getRegisteredDispatchSessionLines(input: Record<string, any>): string[] | null {
  const key = input?._transcriptSessionLinesKey
  return typeof key === "string" ? (dispatchSessionLines.get(key) ?? null) : null
}

export const CURRENT_SESSION_USAGE_MAX_TURNS = 30
export const CURRENT_SESSION_USAGE_MAX_AGE_MS = 20 * 60 * 1000

export interface CurrentSessionUsageRecencyOptions {
  maxTurns?: number
  maxAgeMs?: number
  /** Events this recent always count, however many turns have passed. Off by default. */
  minAgeMs?: number
  /** Only this many of the most recently used skills count. Unlimited by default. */
  maxSkills?: number
  nowMs?: number
}

export type CurrentSessionUsageEventKind =
  "tool" | "skill" | "bash-command" | "read-file" | "written-file"

export interface CurrentSessionUsageEvent {
  kind: CurrentSessionUsageEventKind
  value: string
  turnIndex: number
  timestamp: string | null
  source?: "agent" | "user"
}

/**
 * Lightweight current-session usage data that can be injected by dispatch
 * without requiring a full transcript summary.
 */
export interface CurrentSessionToolUsage {
  toolNames: string[]
  skillInvocations: string[]
  readFiles?: string[]
  writtenFiles?: string[]
  events?: CurrentSessionUsageEvent[]
}

export interface RecentCurrentSessionUsage extends CurrentSessionToolUsage {
  bashCommands: string[]
  readFiles: string[]
  writtenFiles: string[]
  events: CurrentSessionUsageEvent[]
}

export interface CurrentSessionTaskToolStats {
  toolNames: string[]
  totalToolCalls: number
  taskToolUsed: boolean
  lastTaskToolCallIndex: number
  callsSinceLastTaskTool: number
}

const GIT_PUSH_PATTERN = gitSubcommandRe("push\\b")

/** Patterns indicating successful test or build runs. */
const SUCCESSFUL_TEST_PATTERNS = [
  /\bpassed\b/i,
  /\bsucceeded?\b/i,
  /\bgreen\b/i,
  /✅.*passed/,
  /all\s+tests?.*passed/i,
  /test\s+run.*success/i,
]

/** Patterns indicating docs-only changes. */
const DOCS_ONLY_PATTERNS = [/\.md$/i, /README/i, /CHANGELOG/i, /docs\//i, /\.mdx$/i]

/** Extract ISO timestamp from transcript JSONL entry. */
function timestampFromEntry(entry: unknown): string | null {
  return (entry as { timestamp?: string } | undefined)?.timestamp ?? null
}

/** Count successful test/build runs in bash output. */
function countSuccessfulTests(bashCommands: string[]): number {
  let count = 0
  for (const cmd of bashCommands) {
    for (const pattern of SUCCESSFUL_TEST_PATTERNS) {
      if (pattern.test(cmd)) {
        count++
        break
      }
    }
  }
  return count
}

/** Classify session scope based on changes and bash commands. */
function classifySessionScope(bashCommands: string[]): SessionScope {
  // Check for docs-only changes
  const docsOnlyCount = bashCommands.filter((cmd) =>
    DOCS_ONLY_PATTERNS.some((p) => p.test(cmd))
  ).length

  const totalRelevant = bashCommands.length
  if (docsOnlyCount === totalRelevant) return "docs-only"

  // Check for test-heavy sessions (many successful test runs)
  const testCount = countSuccessfulTests(bashCommands)
  if (testCount >= 5) return "large"
  if (testCount >= 2) return "small-fix"

  // Check for edit-heavy sessions
  const editCommands = bashCommands.filter((cmd) =>
    /edit|commit|add|write|modify/i.test(cmd)
  ).length

  if (editCommands <= 2) return "trivial"
  if (editCommands <= 5) return "small-fix"
  return "large"
}

/**
 * Extract session-boundary-aware lines from a full transcript text.
 * Mirrors readSessionLines() in hook-utils.ts: returns only lines after the
 * last Claude or Codex compaction marker so pre-session content is excluded
 * from hook checks.
 */
export function extractSessionLines(jsonlText: string): string[] {
  const allLines = splitJsonlLines(jsonlText)
  return filterSessionLines(allLines).sessionLines
}

/**
 * Filter an array of JSONL lines to return only those after the last compaction boundary.
 */
function filterSessionLines(allLines: string[]): { sessionLines: string[]; sawSystem: boolean } {
  let sessionStartIdx = 0
  for (let i = allLines.length - 1; i >= 0; i--) {
    const raw = allLines[i]
    if (!raw?.trim()) continue
    if (isSessionBoundaryLine(raw)) {
      sessionStartIdx = i + 1
      break
    }
  }
  return {
    sessionLines: sessionStartIdx > 0 ? allLines.slice(sessionStartIdx) : allLines,
    sawSystem: sessionStartIdx > 0,
  }
}

/** A boundary entry carries one of these values as a JSON string, whatever the spacing. */
const SESSION_BOUNDARY_MARKERS = ['"system"', '"compacted"', '"context_compacted"'] as const

/**
 * Whether a transcript line starts a new session window (a system or compaction entry).
 *
 * Callers scan a whole transcript tail for the last boundary and repeat the scan each time the
 * tail is widened. Parsing every line for that kept the daemon's thread in the JSON parser, so a
 * line is only parsed when it contains one of the marker values; a substring check rejects the
 * rest.
 */
export function isSessionBoundaryLine(line: string): boolean {
  if (!SESSION_BOUNDARY_MARKERS.some((marker) => line.includes(marker))) return false
  const parsed = tryParseJsonLine(line) as
    | { type?: string; payload?: { type?: string } }
    | undefined
  if (parsed?.type === "system" || parsed?.type === "compacted") return true
  return parsed?.type === "event_msg" && parsed.payload?.type === "context_compacted"
}

export async function readCurrentSessionLines(transcriptPath: string): Promise<string[] | null> {
  let sessionLines: string[] = []
  const result = await readJsonlTailText(transcriptPath, {
    isEnough: (text, meta) => {
      const filtered = filterSessionLines(splitJsonlLines(text))
      sessionLines = filtered.sessionLines
      return filtered.sawSystem || meta.reachedStart
    },
  })
  return result ? sessionLines : null
}

/**
 * Parse a transcript JSONL string in a single pass and extract all derived
 * facts that hooks need. Returns a TranscriptSummary.
 */
interface ToolBlock {
  id?: string
  type?: string
  name?: string
  input?: {
    name?: string
    action?: string
    query?: string
    limit?: number
    offset?: number
    command?: string
    cmd?: string
    patch?: string
    code?: string
    input?: string
    file_path?: string
    path?: string
    paths?: string[]
    skill?: string
  }
}

interface CodexFunctionCallPayload {
  call_id?: string
  type?: string
  name?: string
  arguments?: string | ToolBlock["input"]
  input?: string | ToolBlock["input"]
}

function parseCodexFunctionCallInput(
  rawArguments: CodexFunctionCallPayload["arguments"],
  toolName?: string
): ToolBlock["input"] {
  if (!rawArguments) return undefined
  if (typeof rawArguments !== "string") return rawArguments
  try {
    const parsed = JSON.parse(rawArguments) as ToolBlock["input"]
    return parsed && typeof parsed === "object" ? parsed : undefined
  } catch {
    if (toolName === "apply_patch" || toolName === "functions.apply_patch") {
      return { patch: rawArguments }
    }
    if (toolName === "exec" || toolName === "functions.exec") return { code: rawArguments }
    return { input: rawArguments }
  }
}

interface ParsedToolEntry {
  type?: string
  message?: { content?: ToolBlock[] }
  payload?: CodexFunctionCallPayload
}

function extractCodexToolBlock(entry: ParsedToolEntry | undefined): ToolBlock[] {
  const payload = entry?.payload
  if (entry?.type !== "response_item" || !payload?.name) return []
  if (payload.type !== "function_call" && payload.type !== "custom_tool_call") return []

  const rawInput = payload.type === "custom_tool_call" ? payload.input : payload.arguments
  return [
    {
      type: "tool_use",
      id: payload.call_id,
      name: payload.name,
      input: parseCodexFunctionCallInput(rawInput, payload.name),
    },
  ]
}

function toolBlocksFromEntry(entry: ParsedToolEntry | undefined): ToolBlock[] {
  if (entry?.type !== "assistant") return extractCodexToolBlock(entry)
  const content = entry.message?.content
  return Array.isArray(content) ? content : []
}

/** Tool calls made on one transcript line, in the shape Claude or Codex records them. */
export function parseAssistantToolBlocks(line: string): ToolBlock[] {
  if (!mayContainTranscriptToolCall(line)) return []
  return toolBlocksFromEntry(tryParseJsonLine(line) as ParsedToolEntry | undefined)
}

interface ToolResultEntry {
  type?: string
  sessionId?: string
  session_id?: string
  cwd?: string
  message?: {
    content?: Array<{ type?: string; tool_use_id?: string; is_error?: boolean; content?: unknown }>
  }
  payload?: { type?: string; call_id?: string; output?: unknown; cwd?: string; id?: string }
}

function successfulResultOutput(output: unknown): boolean {
  const text = typeof output === "string" ? output : JSON.stringify(output ?? "")
  return !/(?:"isError"\s*:\s*true|"exit_code"\s*:\s*[1-9]\d*|(?:Exit code:|Process exited with code)\s*[1-9]\d*|^Error:|^Error running tool)/im.test(
    text
  )
}

/** One completed tool call paired with the result the transcript recorded for it. */
export interface ToolCallOutcome {
  name: string
  success: boolean
  resultText: string
}

function resultText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? "")
}

function resultOutcomes(entry: ToolResultEntry): Array<[string, boolean, string]> {
  return resultStates(entry).map(([id, success]) => [id, success, outcomeTextById(entry, id)])
}

/** Text of each successful tool result on one transcript line, with the call it answers. */
export function successfulToolResults(line: string): Array<{ id: string; text: string }> {
  const entry = tryParseJsonLine(line) as ToolResultEntry | undefined
  if (!entry) return []
  return resultOutcomes(entry)
    .filter(([, success]) => success)
    .map(([id, , text]) => ({ id, text }))
}

function outcomeTextById(entry: ToolResultEntry, id: string): string {
  const block = entry.message?.content?.find((candidate) => candidate.tool_use_id === id)
  if (block) return resultText(block.content)
  return resultText(entry.payload?.output)
}

/**
 * Completed tool calls paired with their result state and text.
 *
 * A PreToolUse denial appears here as an unsuccessful call whose text carries the
 * denying gate's message. That is the only transcript signal separating "the agent
 * was blocked and retried" from "the agent called this tool and it worked" —
 * `toolNames` alone records the attempt, not its outcome.
 */
function recordToolCallNames(line: string, calls: Map<string, string>): void {
  for (const block of parseAssistantToolBlocks(line)) {
    if (block.type === "tool_use" && block.id) calls.set(block.id, block.name ?? "")
  }
}

function collectLineOutcomes(line: string, calls: Map<string, string>): ToolCallOutcome[] {
  const entry = tryParseJsonLine(line) as ToolResultEntry | undefined
  if (!entry) return []
  const outcomes: ToolCallOutcome[] = []
  for (const [id, success, text] of resultOutcomes(entry)) {
    const name = calls.get(id)
    if (name !== undefined) outcomes.push({ name, success, resultText: text })
  }
  return outcomes
}

export function collectToolCallOutcomes(lines: string[]): ToolCallOutcome[] {
  const calls = new Map<string, string>()
  const outcomes: ToolCallOutcome[] = []
  for (const line of lines) {
    if (!line?.trim()) continue
    recordToolCallNames(line, calls)
    outcomes.push(...collectLineOutcomes(line, calls))
  }
  return outcomes
}

function resultStates(entry: ToolResultEntry): Array<[string, boolean]> {
  if (entry.type === "user" && Array.isArray(entry.message?.content)) {
    return entry.message.content
      .filter((block) => block.type === "tool_result" && typeof block.tool_use_id === "string")
      .map((block) => [block.tool_use_id!, block.is_error !== true])
  }
  const payload = entry.payload
  if (
    entry.type === "response_item" &&
    payload?.call_id &&
    (payload.type === "function_call_output" || payload.type === "custom_tool_call_output")
  ) {
    return [[payload.call_id, successfulResultOutput(payload.output)]]
  }
  return []
}

function scopedEvidenceLines(
  lines: string[],
  source: { session_id?: string; cwd?: string }
): string[] {
  let contextCwd: string | undefined
  let contextSession: string | undefined
  return extractSessionLines(lines.join("\n")).filter((line) => {
    const entry = tryParseJsonLine(line) as ToolResultEntry | undefined
    if (!entry) return false
    if (entry.type === "turn_context") contextCwd = entry.payload?.cwd
    if (entry.type === "session_meta") contextSession = entry.payload?.id
    return matchesEvidenceScope(entry, source, { cwd: contextCwd, session_id: contextSession })
  })
}

function matchesEvidenceScope(
  entry: ToolResultEntry,
  source: { session_id?: string; cwd?: string },
  context: { session_id?: string; cwd?: string }
): boolean {
  const sessionId = entry.sessionId ?? entry.session_id ?? context.session_id
  const cwd = entry.cwd ?? context.cwd
  if (source.session_id && sessionId && sessionId !== source.session_id) return false
  return !(source.cwd && cwd && cwd !== source.cwd)
}

/** Completed calls only: failed or missing results never prove a prerequisite. */
export function getSuccessfulToolCalls(
  lines: string[],
  source: { session_id?: string; cwd?: string } = {},
  options: CurrentSessionUsageRecencyOptions = {}
): ToolBlock[] {
  return getRecentSessionEvidence(lines, source, options).calls
}

/** Typed Claude commands have no tool result. Scope and age them alongside completed calls. */
export function getRecentSessionEvidence(
  lines: string[],
  source: { session_id?: string; cwd?: string },
  options: CurrentSessionUsageRecencyOptions
): { calls: ToolBlock[]; loadedSkill(name: string, path: string | null): boolean } {
  const calls = new Map<string, { block: ToolBlock; event: CurrentSessionUsageEvent }>()
  const results = new Map<string, boolean>()
  const commands: CurrentSessionUsageEvent[] = []
  let turnIndex = 0
  for (const line of scopedEvidenceLines(lines, source)) {
    const entry = tryParseJsonLine(line) as ToolResultEntry
    if (isUserTurnEntry(entry)) turnIndex++
    const timestamp = timestampFromEntry(entry)
    const skill = typedSkillCommandFromEntry(entry)
    if (skill) commands.push({ kind: "skill", value: skill, turnIndex, timestamp })
    for (const block of toolBlocksFromEntry(entry)) {
      if (block.type !== "tool_use" || !block.id) continue
      calls.set(block.id, {
        block,
        event: { kind: "tool", value: block.id, turnIndex, timestamp },
      })
    }
    for (const [id, success] of resultStates(entry)) {
      if (calls.has(id)) results.set(id, success)
    }
  }
  const recentIds = new Set(
    filterRecentUsageEvents(
      [...calls.values()].map(({ event }) => event),
      turnIndex,
      options
    ).map((event) => event.value)
  )
  const successful = [...calls.entries()]
    .filter(([id]) => results.get(id) === true && recentIds.has(id))
    .map(([, { block }]) => block)
  const recentCommands = filterRecentUsageEvents(commands, turnIndex, options)
  return {
    calls: successful,
    loadedSkill(name: string, path: string | null): boolean {
      return (
        recentCommands.some((event) => event.value === name) ||
        successful.some((call) => toolLoadsSkill(call.name ?? "", call.input, name, path))
      )
    },
  }
}

/** Match native invocation or an actual read of the resolved skill file. */
export function toolLoadsSkill(
  name: string,
  input: ToolBlock["input"],
  skillName: string,
  skillFilePath: string | null
): boolean {
  if (name === "Skill") return extractSkillNameFromToolInput(input) === skillName
  if (extractSkillQueryNames(name, input).includes(skillName)) return true
  if (!skillFilePath) return false
  if (READ_TOOLS.has(name)) return getFileReadTargets(name, input).includes(skillFilePath)
  if (!extractDirectSkillReadInvocations({ input }, name).includes(skillName)) return false
  const text = skillReadCommandText(input)
  return text.split(/[\s"'`]+/).includes(skillFilePath)
}

function skillReadCommandText(input: ToolBlock["input"]): string {
  return input?.command ?? input?.cmd ?? input?.code ?? input?.input ?? ""
}

export interface SummaryAccumulator {
  toolNames: string[]
  bashCommands: string[]
  skillInvocations: string[]
  readFiles: string[]
  writtenFiles: string[]
  hasGitPush: boolean
  firstTimestamp: string | null
  lastTimestamp: string | null
}

export function createEmptySummaryAccumulator(): SummaryAccumulator {
  return {
    toolNames: [],
    bashCommands: [],
    skillInvocations: [],
    readFiles: [],
    writtenFiles: [],
    hasGitPush: false,
    firstTimestamp: null,
    lastTimestamp: null,
  }
}

function extractToolName(block: ToolBlock): string {
  return block?.name ?? ""
}

function extractShellCommand(block: ToolBlock, name: string): string {
  return isShellTool(name) ? (block?.input?.command ?? block?.input?.cmd ?? "") : ""
}

function accumulateShellCommand(block: ToolBlock, name: string, acc: SummaryAccumulator): void {
  const cmd = extractShellCommand(block, name)
  if (!cmd) return
  acc.bashCommands.push(normalizeCommand(cmd))
  if (!acc.hasGitPush && GIT_PUSH_PATTERN.test(cmd)) acc.hasGitPush = true
}

function extractDirectSkillReadInvocations(block: ToolBlock, name: string): string[] {
  const queriedSkill = extractSkillNameFromSkillQuery(name, block.input)
  if (queriedSkill) return [queriedSkill]
  if (READ_TOOLS.has(name)) {
    return extractSkillNamesFromPathValues(extractPathValuesFromToolInput(block.input))
  }

  if (name === "exec" || name === "functions.exec") {
    return extractSkillNamesFromCodexExecCode(block.input?.code ?? block.input?.input ?? "")
  }

  if (!isShellTool(name)) return []
  const command = normalizeCommand(extractShellCommand(block, name)).trim()
  return extractSkillNamesFromShellSkillUsageCommand(command)
}

function appendSkillInvocations(skills: string[], acc: SummaryAccumulator): void {
  for (const skill of skills) {
    if (!acc.skillInvocations.includes(skill)) acc.skillInvocations.push(skill)
  }
}

function accumulateFilePaths(block: ToolBlock, name: string, acc: SummaryAccumulator): void {
  for (const filePath of getFileReadTargets(name, block.input)) {
    if (!acc.readFiles.includes(filePath)) acc.readFiles.push(filePath)
  }
  if (isFileEditTool(name)) {
    for (const filePath of extractFileEditTargetPaths(block.input ?? {})) {
      if (!acc.writtenFiles.includes(filePath)) acc.writtenFiles.push(filePath)
    }
  }
}

function processToolBlock(block: ToolBlock, acc: SummaryAccumulator): void {
  if (block?.type !== "tool_use") return
  const name = extractToolName(block)
  if (!name) return
  acc.toolNames.push(name)
  accumulateShellCommand(block, name, acc)
  if (name === "Skill") {
    const skill = extractSkillNameFromToolInput(block.input)
    if (skill) acc.skillInvocations.push(skill)
  }
  appendSkillInvocations(extractDirectSkillReadInvocations(block, name), acc)
  accumulateFilePaths(block, name, acc)
}

function collectShellCommandUsageEvents(
  block: ToolBlock,
  name: string,
  turnIndex: number,
  timestamp: string | null
): CurrentSessionUsageEvent[] {
  const command = extractShellCommand(block, name)
  if (!command) return []
  return [
    {
      kind: "bash-command",
      value: normalizeCommand(command),
      turnIndex,
      timestamp,
    },
  ]
}

function collectSkillUsageEventsFromBlock(
  block: ToolBlock,
  name: string,
  turnIndex: number,
  timestamp: string | null
): CurrentSessionUsageEvent[] {
  const skills = new Set<string>()
  if (name === "Skill") {
    const skill = extractSkillNameFromToolInput(block.input)
    if (skill) skills.add(skill)
  }
  for (const skill of extractDirectSkillReadInvocations(block, name)) skills.add(skill)
  return [...skills].map((value) => ({
    kind: "skill",
    value,
    turnIndex,
    timestamp,
    source: "agent",
  }))
}

function collectFileUsageEventsFromBlock(
  block: ToolBlock,
  name: string,
  turnIndex: number,
  timestamp: string | null
): CurrentSessionUsageEvent[] {
  const events: CurrentSessionUsageEvent[] = []
  for (const filePath of getFileReadTargets(name, block.input)) {
    events.push({ kind: "read-file", value: filePath, turnIndex, timestamp, source: "agent" })
  }
  if (isFileEditTool(name)) {
    for (const filePath of extractFileEditTargetPaths(block.input ?? {})) {
      events.push({ kind: "written-file", value: filePath, turnIndex, timestamp, source: "agent" })
    }
  }
  return events
}

function collectToolUsageEventsFromBlock(
  block: ToolBlock,
  turnIndex: number,
  timestamp: string | null
): CurrentSessionUsageEvent[] {
  if (block?.type !== "tool_use") return []
  const name = extractToolName(block)
  if (!name) return []

  const events: CurrentSessionUsageEvent[] = [{ kind: "tool", value: name, turnIndex, timestamp }]
  events.push(...collectShellCommandUsageEvents(block, name, turnIndex, timestamp))
  events.push(...collectSkillUsageEventsFromBlock(block, name, turnIndex, timestamp))
  events.push(...collectFileUsageEventsFromBlock(block, name, turnIndex, timestamp))
  return events
}

interface UserMessageContentBlock {
  type?: string
  text?: string
}

interface ParsedTranscriptEntry {
  type?: string
  operation?: string
  content?: string | UserMessageContentBlock[]
  message?: { content?: string | UserMessageContentBlock[] }
  payload?: {
    type?: string
    role?: string
    content?: string | UserMessageContentBlock[]
  }
  attachment?: { type?: string; prompt?: string }
}

function extractTextFromUserMessage(
  content: string | UserMessageContentBlock[] | undefined
): string {
  if (typeof content === "string") return stripUserQueryWrapper(content)
  if (!Array.isArray(content)) return ""
  return stripUserQueryWrapper(
    content
      .filter((b) => b?.type === "text" || b?.type === "input_text")
      .map((b) => b.text ?? "")
      .join("")
  )
}

function extractUserEntryText(entry: ParsedTranscriptEntry): string {
  const texts = [
    extractTextFromUserMessage(entry.message?.content),
    extractTextFromUserMessage(entry.content),
  ].filter(Boolean)
  return texts.join("\n")
}

/** Only the host's command tag is evidence here, never a mention or a tool result. */
export function typedSkillCommandFromEntry(entry: ParsedTranscriptEntry): string | null {
  if (entry.type !== "user" && entry.type !== "human") return null
  return extractSkillNameFromCommandTag(extractUserEntryText(entry))
}

function extractSlashPromptSkill(
  content: string | UserMessageContentBlock[] | undefined
): string[] {
  const skill = extractSkillNameFromSlashPrompt(extractTextFromUserMessage(content))
  return skill ? [skill] : []
}

function extractQueuedSkillExpansion(entry: ParsedTranscriptEntry): string[] {
  return entry.operation === "enqueue" ? extractSlashPromptSkill(entry.content) : []
}

function extractAttachedSkillExpansion(entry: ParsedTranscriptEntry): string[] {
  if (entry.attachment?.type !== "queued_command") return []
  const skill = extractSkillNameFromSlashPrompt(entry.attachment.prompt)
  return skill ? [skill] : []
}

function extractCodexUserSkillExpansion(entry: ParsedTranscriptEntry): string[] {
  if (entry.payload?.type !== "message" || entry.payload.role !== "user") return []
  return extractSkillNamesFromUserText(extractTextFromUserMessage(entry.payload.content))
}

function skillExpansionsFromEntry(entry: ParsedTranscriptEntry | undefined): string[] {
  switch (entry?.type) {
    case "queue-operation":
      return extractQueuedSkillExpansion(entry)
    case "attachment":
      return extractAttachedSkillExpansion(entry)
    case "response_item":
      return extractCodexUserSkillExpansion(entry)
    case "user":
    case "human":
      // Covers activation banners and legacy command-name tags.
      return extractSkillNamesFromUserText(extractUserEntryText(entry))
    default:
      return []
  }
}

export function collectSessionToolUsage(
  sessionLines: string[],
  acc: SummaryAccumulator = createEmptySummaryAccumulator()
): SummaryAccumulator {
  for (const rawLine of sessionLines) {
    const line = rawLine ?? ""
    if (!line.trim()) continue
    // One parse per line: this runs over whole transcripts on the daemon's thread.
    const entry = tryParseJsonLine(line)
    for (const block of toolBlocksFromEntry(entry as ParsedToolEntry | undefined)) {
      processToolBlock(block, acc)
    }
    appendSkillInvocations(
      skillExpansionsFromEntry(entry as ParsedTranscriptEntry | undefined),
      acc
    )
    const ts = timestampFromEntry(entry)
    if (ts) {
      if (!acc.firstTimestamp) acc.firstTimestamp = ts
      acc.lastTimestamp = ts
    }
  }
  return acc
}

export function collectCurrentSessionUsageEvents(
  sessionLines: string[]
): CurrentSessionUsageEvent[] {
  return measureSynchronousWork(
    "transcript usage scan",
    () => {
      const events: CurrentSessionUsageEvent[] = []
      let turnIndex = 0
      for (const rawLine of sessionLines) {
        const line = rawLine ?? ""
        if (!line.trim() || !mayContainTranscriptUsage(line)) continue
        const entry = tryParseJsonLine(line) as
          | { type?: string; payload?: { type?: string } }
          | undefined
        // Count user/human entries as turns, not raw JSONL lines (attachments, ai-title,
        // and queue-operation entries shouldn't burn turns). Hosts also log every tool
        // result as a user entry, so in practice a turn is closer to one tool call.
        if (isUserTurnEntry(entry)) turnIndex++
        events.push(...collectUsageEventsForEntry(entry, turnIndex))
      }
      return events
    },
    sessionLines.length
  )
}

function isUserTurnEntry(
  entry: { type?: string; payload?: { type?: string } } | undefined
): boolean {
  if (entry?.type === "user" || entry?.type === "human") return true
  return entry?.type === "event_msg" && entry.payload?.type === "user_message"
}

/** Takes the already-parsed entry: the caller's loop runs over whole transcripts. */
function collectUsageEventsForEntry(entry: unknown, turnIndex: number): CurrentSessionUsageEvent[] {
  const events: CurrentSessionUsageEvent[] = []
  const timestamp = timestampFromEntry(entry)
  for (const block of toolBlocksFromEntry(entry as ParsedToolEntry | undefined)) {
    events.push(...collectToolUsageEventsFromBlock(block, turnIndex, timestamp))
  }
  for (const skill of skillExpansionsFromEntry(entry as ParsedTranscriptEntry | undefined)) {
    events.push({ kind: "skill", value: skill, turnIndex, timestamp, source: "user" })
  }
  return events
}

function resolveUsageRecencyOptions(
  options: CurrentSessionUsageRecencyOptions = {}
): Required<CurrentSessionUsageRecencyOptions> {
  return {
    maxTurns: options.maxTurns ?? CURRENT_SESSION_USAGE_MAX_TURNS,
    maxAgeMs: options.maxAgeMs ?? CURRENT_SESSION_USAGE_MAX_AGE_MS,
    minAgeMs: options.minAgeMs ?? 0,
    maxSkills: options.maxSkills ?? Infinity,
    nowMs: options.nowMs ?? Date.now(),
  }
}

function isTimestampWithinWindow(
  timestamp: string | null,
  nowMs: number,
  maxAgeMs: number
): boolean {
  if (maxAgeMs < 0) return true
  if (!timestamp) return false
  const eventMs = Date.parse(timestamp)
  if (!Number.isFinite(eventMs)) return false
  return nowMs - eventMs <= maxAgeMs
}

export function filterRecentCurrentSessionUsageEvents(
  sessionLines: string[],
  options: CurrentSessionUsageRecencyOptions = {}
): CurrentSessionUsageEvent[] {
  const events = collectCurrentSessionUsageEvents(sessionLines)
  if (events.length === 0) return []

  // turnIndex now counts user/human messages, not raw line positions; the last
  // event's turnIndex is the freshest "current turn" reference for windowing.
  const lastTurnIndex = events.reduce((acc, event) => Math.max(acc, event.turnIndex), 0)
  return filterRecentUsageEvents(events, lastTurnIndex, options)
}

function filterRecentUsageEvents(
  events: CurrentSessionUsageEvent[],
  lastTurnIndex: number,
  options: CurrentSessionUsageRecencyOptions = {}
): CurrentSessionUsageEvent[] {
  const { maxTurns, maxAgeMs, minAgeMs, nowMs } = resolveUsageRecencyOptions(options)
  const firstAllowedTurnIndex = Math.max(0, lastTurnIndex - maxTurns + 1)
  return events.filter(
    (event) =>
      (event.turnIndex >= firstAllowedTurnIndex &&
        isTimestampWithinWindow(event.timestamp, nowMs, maxAgeMs)) ||
      (minAgeMs > 0 && isTimestampWithinWindow(event.timestamp, nowMs, minAgeMs))
  )
}

function usageFromEvents(events: CurrentSessionUsageEvent[]): RecentCurrentSessionUsage {
  return {
    toolNames: events.filter((event) => event.kind === "tool").map((event) => event.value),
    skillInvocations: events.filter((event) => event.kind === "skill").map((event) => event.value),
    bashCommands: events
      .filter((event) => event.kind === "bash-command")
      .map((event) => event.value),
    readFiles: events.filter((event) => event.kind === "read-file").map((event) => event.value),
    writtenFiles: events
      .filter((event) => event.kind === "written-file")
      .map((event) => event.value),
    events,
  }
}

async function readRecentSessionUsage(
  transcriptPath: string,
  options?: CurrentSessionUsageRecencyOptions
): Promise<RecentCurrentSessionUsage> {
  return (await tryReadRecentSessionUsage(transcriptPath, options)) ?? usageFromEvents([])
}

async function tryReadRecentSessionUsage(
  transcriptPath: string,
  options?: CurrentSessionUsageRecencyOptions
): Promise<RecentCurrentSessionUsage | null> {
  try {
    const sessionLines = await readCurrentSessionLines(transcriptPath)
    if (!sessionLines) return null
    return usageFromEvents(filterRecentCurrentSessionUsageEvents(sessionLines, options))
  } catch {
    return null
  }
}

async function readSessionToolUsage(transcriptPath: string): Promise<SummaryAccumulator> {
  try {
    const sessionLines = await readCurrentSessionLines(transcriptPath)
    return sessionLines ? collectSessionToolUsage(sessionLines) : createEmptySummaryAccumulator()
  } catch {
    return createEmptySummaryAccumulator()
  }
}

function transcriptPathFromUsageSource(source: string | Record<string, any>): string {
  if (typeof source === "string") return source
  return typeof source.transcript_path === "string" ? source.transcript_path : ""
}

const USAGE_EVENT_KINDS = new Set<string>([
  "tool",
  "skill",
  "bash-command",
  "read-file",
  "written-file",
])

function isCurrentSessionUsageEvent(value: unknown): value is CurrentSessionUsageEvent {
  if (!value || typeof value !== "object") return false
  const event = value as Record<string, unknown>
  const hasValidTimestamp = typeof event.timestamp === "string" || event.timestamp === null
  return (
    typeof event.kind === "string" &&
    USAGE_EVENT_KINDS.has(event.kind) &&
    typeof event.value === "string" &&
    typeof event.turnIndex === "number" &&
    hasValidTimestamp
  )
}

export function getCurrentSessionToolUsage(
  input: Record<string, any>
): CurrentSessionToolUsage | null {
  const usage = input?._currentSessionToolUsage
  if (usage && typeof usage === "object") {
    const candidate = usage as Record<string, any>
    if (Array.isArray(candidate.toolNames) && Array.isArray(candidate.skillInvocations)) {
      return {
        toolNames: candidate.toolNames.filter((v): v is string => typeof v === "string"),
        skillInvocations: candidate.skillInvocations.filter(
          (v): v is string => typeof v === "string"
        ),
        readFiles: Array.isArray(candidate.readFiles)
          ? candidate.readFiles.filter((v): v is string => typeof v === "string")
          : undefined,
        writtenFiles: Array.isArray(candidate.writtenFiles)
          ? candidate.writtenFiles.filter((v): v is string => typeof v === "string")
          : undefined,
        events: Array.isArray(candidate.events)
          ? candidate.events.filter(isCurrentSessionUsageEvent)
          : undefined,
      }
    }
  }

  const summary = getTranscriptSummary(input)
  return summary
    ? {
        toolNames: summary.toolNames,
        skillInvocations: summary.skillInvocations,
        readFiles: summary.readFiles,
        writtenFiles: summary.writtenFiles,
        events: collectCurrentSessionUsageEvents(summary.sessionLines),
      }
    : null
}

export function findLastTaskToolCallIndex(toolNames: string[]): number {
  for (let i = toolNames.length - 1; i >= 0; i--) {
    const name = toolNames[i]
    if (name && isTaskTool(name)) return i
  }
  return -1
}

export function deriveCurrentSessionTaskToolStats(
  toolNames: string[]
): CurrentSessionTaskToolStats {
  const totalToolCalls = toolNames.length
  const lastTaskToolCallIndex = findLastTaskToolCallIndex(toolNames)
  return {
    toolNames,
    totalToolCalls,
    taskToolUsed: lastTaskToolCallIndex >= 0,
    lastTaskToolCallIndex,
    callsSinceLastTaskTool:
      lastTaskToolCallIndex >= 0 ? totalToolCalls - 1 - lastTaskToolCallIndex : totalToolCalls,
  }
}

/**
 * Read the current session transcript and return every assistant tool name in order.
 * Only lines after the last compaction boundary are considered.
 */
export async function getToolsUsedForCurrentSession(
  source: string | Record<string, any>
): Promise<string[]> {
  if (typeof source !== "string") {
    const usage = getCurrentSessionToolUsage(source)
    if (usage) return usage.toolNames
  }
  const transcriptPath = transcriptPathFromUsageSource(source)
  return transcriptPath ? (await readSessionToolUsage(transcriptPath)).toolNames : []
}

export async function getRecentCurrentSessionUsage(
  source: string | Record<string, any>,
  options?: CurrentSessionUsageRecencyOptions
): Promise<RecentCurrentSessionUsage> {
  if (typeof source !== "string") {
    const inputUsage = await getRecentUsageFromInput(source, options)
    if (inputUsage) return inputUsage
  }
  const transcriptPath = transcriptPathFromUsageSource(source)
  return transcriptPath ? readRecentSessionUsage(transcriptPath, options) : usageFromEvents([])
}

function filterCachedUsageEvents(
  source: Record<string, any>,
  options?: CurrentSessionUsageRecencyOptions
): CurrentSessionUsageEvent[] {
  const events = getCurrentSessionToolUsage(source)?.events
  if (!events) return []
  const lastTurnIndex = events.reduce((latest, event) => Math.max(latest, event.turnIndex), 0)
  return filterRecentUsageEvents(events, lastTurnIndex, options)
}

function getEnrichedSessionLines(source: Record<string, any>): string[] | null {
  const registeredLines = getRegisteredDispatchSessionLines(source)
  if (registeredLines) return registeredLines
  return getTranscriptSummary(source)?.sessionLines ?? null
}

function filterEnrichedUsageEvents(
  enrichedLines: string[] | null,
  options?: CurrentSessionUsageRecencyOptions
): CurrentSessionUsageEvent[] {
  return enrichedLines ? filterRecentCurrentSessionUsageEvents(enrichedLines, options) : []
}

async function readTranscriptUsageWithoutEnrichedLines(
  transcriptPath: string,
  enrichedLines: string[] | null,
  options?: CurrentSessionUsageRecencyOptions
): Promise<RecentCurrentSessionUsage | null> {
  if (!transcriptPath || enrichedLines) return null
  return tryReadRecentSessionUsage(transcriptPath, options)
}

async function getRecentUsageFromInput(
  source: Record<string, any>,
  options?: CurrentSessionUsageRecencyOptions
): Promise<RecentCurrentSessionUsage | null> {
  const enrichedLines = getEnrichedSessionLines(source)
  const transcriptPath = transcriptPathFromUsageSource(source)
  const transcriptUsage = await readTranscriptUsageWithoutEnrichedLines(
    transcriptPath,
    enrichedLines,
    options
  )
  const summaryEvents = filterEnrichedUsageEvents(enrichedLines, options)
  const cachedEvents = filterCachedUsageEvents(source, options)
  if (summaryEvents.length === 0 && !transcriptUsage && cachedEvents.length === 0) return null

  // Merge transcript and daemon-cache events so user-typed `/skill` expansions
  // and agent-invoked tool calls are both surfaced to recency gates.
  const transcriptEvents = mergeUsageEvents(summaryEvents, transcriptUsage?.events ?? [])
  return usageFromEvents(mergeUsageEvents(transcriptEvents, cachedEvents))
}

function eventTimeMs(event: CurrentSessionUsageEvent): number {
  return (event.timestamp && Date.parse(event.timestamp)) || 0
}

/**
 * Skill names from the `maxSkills` most recently used skills, in their original order.
 * `plugin:skill` and `skill` name the same skill, so they share one place in the ranking.
 */
function latestSkillNames(events: CurrentSessionUsageEvent[], maxSkills: number): string[] {
  const baseName = (event: CurrentSessionUsageEvent) => event.value.split(":").pop()!
  const skills = events.filter((event) => event.kind === "skill")
  const newestFirst = skills.toReversed().sort((a, b) => eventTimeMs(b) - eventTimeMs(a))
  const latest = new Set([...new Set(newestFirst.map(baseName))].slice(0, maxSkills))
  return skills.filter((event) => latest.has(baseName(event))).map((event) => event.value)
}

function mergeUsageEvents(
  primary: CurrentSessionUsageEvent[],
  secondary: CurrentSessionUsageEvent[]
): CurrentSessionUsageEvent[] {
  if (secondary.length === 0 && primary.length === 0) return primary
  const merged: CurrentSessionUsageEvent[] = []
  const skillPositions = new Map<string, number>()
  const seenToolish = new Set<string>()
  for (const event of [...primary, ...secondary]) {
    if (event.kind === "skill") {
      const position = skillPositions.get(event.value)
      if (position === undefined) {
        skillPositions.set(event.value, merged.length)
        merged.push(event)
      } else if (eventTimeMs(event) > eventTimeMs(merged[position]!)) {
        // Keep the latest use: re-reading a skill must make it recent again.
        merged[position] = event
      }
      continue
    }
    const key = `${event.kind}|${event.value}|${event.turnIndex}`
    if (seenToolish.has(key)) continue
    seenToolish.add(key)
    merged.push(event)
  }
  return merged
}

export async function getRecentToolsUsedForCurrentSession(
  source: string | Record<string, any>,
  options?: CurrentSessionUsageRecencyOptions
): Promise<string[]> {
  return (await getRecentCurrentSessionUsage(source, options)).toolNames
}

/**
 * Read the current session transcript and return every skill invoked via the Skill tool.
 * Only lines after the last compaction boundary are considered.
 */
export async function getSkillsUsedForCurrentSession(
  source: string | Record<string, any>
): Promise<string[]> {
  if (typeof source !== "string") {
    const usage = getCurrentSessionToolUsage(source)
    if (usage) return usage.skillInvocations
  }
  const transcriptPath = transcriptPathFromUsageSource(source)
  return transcriptPath ? (await readSessionToolUsage(transcriptPath)).skillInvocations : []
}

export async function getRecentSkillsUsedForCurrentSession(
  source: string | Record<string, any>,
  options?: CurrentSessionUsageRecencyOptions
): Promise<string[]> {
  const { events } = await getRecentCurrentSessionUsage(source, options)
  return latestSkillNames(events, options?.maxSkills ?? Infinity)
}

export async function getCurrentSessionTaskToolStats(
  source: string | Record<string, any>
): Promise<CurrentSessionTaskToolStats> {
  return deriveCurrentSessionTaskToolStats(await getToolsUsedForCurrentSession(source))
}

/**
 * Read the current session transcript and return normalised Bash/Shell commands.
 * Only lines after the last compaction boundary are considered.
 */
export async function getBashCommandsUsedForCurrentSession(
  transcriptPath: string
): Promise<string[]> {
  return (await readSessionToolUsage(transcriptPath)).bashCommands
}

export async function getRecentBashCommandsUsedForCurrentSession(
  source: string | Record<string, any>,
  options?: CurrentSessionUsageRecencyOptions
): Promise<string[]> {
  return (await getRecentCurrentSessionUsage(source, options)).bashCommands
}

export async function getWrittenFilesForCurrentSession(
  source: string | Record<string, any>
): Promise<string[]> {
  if (typeof source !== "string") {
    const usage = getCurrentSessionToolUsage(source)
    if (usage?.writtenFiles) return usage.writtenFiles
  }
  const transcriptPath = transcriptPathFromUsageSource(source)
  return transcriptPath ? (await readSessionToolUsage(transcriptPath)).writtenFiles : []
}

export async function getRecentReadFilesUsedForCurrentSession(
  source: string | Record<string, any>,
  options?: CurrentSessionUsageRecencyOptions
): Promise<string[]> {
  return (await getRecentCurrentSessionUsage(source, options)).readFiles
}

export async function getRecentWrittenFilesUsedForCurrentSession(
  source: string | Record<string, any>,
  options?: CurrentSessionUsageRecencyOptions
): Promise<string[]> {
  return (await getRecentCurrentSessionUsage(source, options)).writtenFiles
}

function matchesSkillFilePath(
  path: string,
  skillName: string,
  skillFilePath?: string | null
): boolean {
  if (skillFilePath && path === skillFilePath) return true
  return path.endsWith(`/${skillName}/SKILL.md`) || path.endsWith(`\\${skillName}\\SKILL.md`)
}

function hasMatchingUsageEvent(
  events: CurrentSessionUsageEvent[] | undefined,
  skillName: string,
  skillFilePath?: string | null
): boolean {
  if (!events) return false
  return events.some(
    (event) =>
      (event.kind === "skill" && event.value === skillName && event.source === "agent") ||
      (event.kind === "read-file" && matchesSkillFilePath(event.value, skillName, skillFilePath))
  )
}

function hasMatchingReadFile(
  readFiles: string[] | undefined,
  skillName: string,
  skillFilePath?: string | null
): boolean {
  if (!readFiles) return false
  return readFiles.some((filePath) => matchesSkillFilePath(filePath, skillName, skillFilePath))
}

function isMatchingAssistantToolBlock(
  block: ToolBlock,
  skillName: string,
  skillFilePath?: string | null
): boolean {
  if (block?.type !== "tool_use") return false
  const name = extractToolName(block)
  if (name === "Skill" && extractSkillNameFromToolInput(block.input) === skillName) return true
  if (extractDirectSkillReadInvocations(block, name).includes(skillName)) return true
  return getFileReadTargets(name, block.input).some((t) =>
    matchesSkillFilePath(t, skillName, skillFilePath)
  )
}

function hasMatchingSessionLineToolBlock(
  sessionLines: string[] | null,
  skillName: string,
  skillFilePath?: string | null
): boolean {
  if (!sessionLines) return false
  for (const line of sessionLines) {
    for (const block of parseAssistantToolBlocks(line)) {
      if (isMatchingAssistantToolBlock(block, skillName, skillFilePath)) return true
    }
  }
  return false
}

function hasMatchingRawToolUsage(usage: unknown, skillName: string): boolean {
  if (!usage || typeof usage !== "object") return false
  const raw = usage as CurrentSessionToolUsage
  if (!Array.isArray(raw.toolNames) || !Array.isArray(raw.skillInvocations)) return false
  return raw.toolNames.includes("Skill") && raw.skillInvocations.includes(skillName)
}

export function hasAgentDirectlyReadOrInvokedSkill(
  source: Record<string, any>,
  skillName: string,
  skillFilePath?: string | null
): boolean {
  if (!skillName) return false

  const usage = getCurrentSessionToolUsage(source)
  if (hasMatchingUsageEvent(usage?.events, skillName, skillFilePath)) return true
  if (hasMatchingReadFile(usage?.readFiles, skillName, skillFilePath)) return true
  if (hasMatchingSessionLineToolBlock(getEnrichedSessionLines(source), skillName, skillFilePath)) {
    return true
  }
  return hasMatchingRawToolUsage(source._currentSessionToolUsage, skillName)
}

export function formatCurrentSessionUsageWindow(
  options: CurrentSessionUsageRecencyOptions = {}
): string {
  const { maxTurns, maxAgeMs, minAgeMs, maxSkills } = resolveUsageRecencyOptions(options)
  let window = `last ${maxTurns} turns and last ${Math.floor(maxAgeMs / 60000)} minutes`
  if (minAgeMs > 0) window += `, or any in the last ${Math.floor(minAgeMs / 60000)} minutes`
  if (Number.isFinite(maxSkills)) {
    window += `; only the last ${maxSkills} skills used count, so re-read an older one`
  }
  return window
}

export function parseTranscriptSummary(jsonlText: string): TranscriptSummary {
  const sessionLines = extractSessionLines(jsonlText)
  return computeSummaryFromSessionLines(sessionLines)
}

/**
 * Compute transcript summary from already-filtered session lines.
 */
export function computeSummaryFromSessionLines(
  sessionLines: string[],
  acc: SummaryAccumulator = collectSessionToolUsage(sessionLines)
): TranscriptSummary {
  const successfulTestRuns = countSuccessfulTests(acc.bashCommands)
  const sessionScope = classifySessionScope(acc.bashCommands)

  let sessionDurationMs = 0
  if (acc.firstTimestamp && acc.lastTimestamp) {
    try {
      const firstMs = new Date(acc.firstTimestamp).getTime()
      const lastMs = new Date(acc.lastTimestamp).getTime()
      sessionDurationMs = Math.max(0, lastMs - firstMs)
    } catch {}
  }

  return {
    ...acc,
    toolCallCount: acc.toolNames.length,
    sessionLines,
    sessionDurationMs,
    successfulTestRuns,
    lastVerificationTime: acc.lastTimestamp,
    sessionScope,
  }
}

/**
 * Read a transcript file and compute the summary. Returns null if the file
 * is missing or unreadable.
 */
export async function computeTranscriptSummary(
  transcriptPath: string
): Promise<TranscriptSummary | null> {
  try {
    const sessionLines = await readCurrentSessionLines(transcriptPath)
    return sessionLines ? computeSummaryFromSessionLines(sessionLines) : null
  } catch {
    return null
  }
}

/**
 * Extract the TranscriptSummary from a hook input payload (injected by dispatch).
 * Returns null if the summary is not present.
 */
export function getTranscriptSummary(input: Record<string, any>): TranscriptSummary | null {
  const summary = input?._transcriptSummary
  if (!summary || typeof summary !== "object") return null
  const s = summary as Record<string, any>
  if (!Array.isArray(s.toolNames)) return null
  return summary as TranscriptSummary
}
