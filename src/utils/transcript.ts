// Transcript parsing utilities for hook scripts.
// Reads Claude Code JSONL transcripts to extract tool calls, commands, and session boundaries.

import {
  getBashCommandsUsedForCurrentSession,
  getReadFilesForCurrentSession,
  getRegisteredDispatchSessionLines,
  getSkillsUsedForCurrentSession,
  getToolsUsedForCurrentSession,
  getTranscriptSummary,
  getWrittenFilesForCurrentSession,
  readCurrentSessionLines,
} from "../transcript-summary.ts"
import { extractTextFromUnknownContent } from "../transcript-utils.ts"
import { tryParseJsonLine } from "./jsonl.ts"
import { reverseJsonlLines } from "./jsonl-reverse.ts"

// ── ANSI stripping ────────────────────────────────────────────────────────────

/**
 * Strip ANSI escape sequences from a string so regex pattern matching works on
 * real terminal output (bun test, biome, tsc, etc. embed colour codes).
 * Uses String.fromCharCode(27) to satisfy the no-control-regex lint rule.
 */
const _ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`, "g")
export function stripAnsi(s: string): string {
  return s.replace(_ANSI_RE, "")
}

// ── Core JSONL reading ────────────────────────────────────────────────────────

/**
 * Extract all `tool_use` blocks from a single JSONL transcript line.
 * Returns [] when the line is not an assistant message, is malformed, or has no tool_use blocks.
 * Never throws — malformed JSON is handled via tryParseJsonLine.
 */
export function extractToolBlocksFromEntry(line: string): Array<Record<string, any>> {
  const entry = tryParseJsonLine(line)
  if (entry === undefined || typeof entry !== "object" || Array.isArray(entry)) return []
  const e = entry as Record<string, any>
  if (e?.type !== "assistant") return []
  const message = (e?.message as Record<string, any> | undefined) ?? {}
  const content = message?.content
  if (!Array.isArray(content)) return []
  return content.filter((block: Record<string, any>) => block?.type === "tool_use")
}

// ── Extractors ────────────────────────────────────────────────────────────────

/**
 * Return every tool name used by the assistant in the current session.
 * Returns [] if the file is missing or unreadable.
 */
export async function extractToolNamesFromTranscript(transcriptPath: string): Promise<string[]> {
  return getToolsUsedForCurrentSession(transcriptPath)
}

/**
 * Extract all shell commands from assistant Bash tool_use blocks in the current session.
 */
export async function extractBashCommands(path: string): Promise<string[]> {
  return getBashCommandsUsedForCurrentSession(path)
}

/**
 * Extract the names of all skills invoked via the Skill tool in the current session.
 */
export async function extractSkillInvocations(path: string): Promise<string[]> {
  return getSkillsUsedForCurrentSession(path)
}

/**
 * Extract all file paths from Read tool calls in a transcript.
 * Used to determine which files the agent has already read this session.
 */
export async function extractReadFilePaths(path: string): Promise<Set<string>> {
  return new Set(await getReadFilesForCurrentSession(path))
}

/**
 * Extract all file paths from Write/Edit tool calls in a transcript.
 * Used to determine which files the agent has written or edited this session.
 */
export async function extractWrittenFilePaths(path: string): Promise<Set<string>> {
  return new Set(await getWrittenFilesForCurrentSession(path))
}

// ── Blocked tool_use detection ────────────────────────────────────────────────

/**
 * Collect the tool_use IDs of calls denied by a PreToolUse hook.
 *
 * When a PreToolUse hook blocks a tool call, the corresponding tool_result
 * contains the denial reason. All hook denial messages end with a mandatory
 * footer (e.g., "You must act on this now"), which is the reliable detection signal.
 */
function collectBlockedIdsFromContent(content: unknown[]): string[] {
  const ids: string[] = []
  for (const block of content) {
    if ((block as Record<string, any>)?.type !== "tool_result") continue
    const text = extractTextFromUnknownContent((block as Record<string, any>).content)
    if (text.includes("You must act on this now") || text.includes("Resolve this block"))
      ids.push(String((block as Record<string, any>).tool_use_id ?? ""))
  }
  return ids
}

function extractBlockedIdsFromEntry(line: string): string[] {
  const entry = tryParseJsonLine(line) as Record<string, any> | undefined
  if (!entry || entry.type !== "user") return []
  const content = entry.message?.content
  return Array.isArray(content) ? collectBlockedIdsFromContent(content) : []
}

export function collectBlockedToolUseIds(lines: string[]): Set<string> {
  const blocked = new Set<string>()
  for (const line of lines) {
    if (!line.trim()) continue
    for (const id of extractBlockedIdsFromEntry(line)) blocked.add(id)
  }
  return blocked
}

// ── Session boundary detection ────────────────────────────────────────────────

/**
 * Read transcript JSONL and return only the lines that belong to the current
 * session — lines that appear AFTER the last `{"type":"system"}` entry.
 *
 * Claude Code inserts a `{"type":"system"}` entry when resuming from a
 * compacted conversation. Events before that boundary are from prior sessions
 * and must not influence history-dependent hooks.
 *
 * Returns all non-empty lines when no boundary is found.
 */
export async function readSessionLines(transcriptPath: string): Promise<string[]> {
  try {
    return (await readCurrentSessionLines(transcriptPath)) ?? []
  } catch {
    return []
  }
}

/**
 * Resolve current-session transcript lines from dispatch enrichment first,
 * falling back to the canonical file reader for standalone hook execution.
 */
export async function resolveSessionLines(
  input: Record<string, any>,
  transcriptPath: string = typeof input.transcript_path === "string" ? input.transcript_path : ""
): Promise<string[]> {
  const registered = getRegisteredDispatchSessionLines(input)
  if (registered) return registered
  const summary = getTranscriptSummary(input)
  if (summary && Array.isArray(summary.sessionLines)) return summary.sessionLines
  return transcriptPath ? readSessionLines(transcriptPath) : []
}

/** An entry can land slightly out of order, so one old timestamp does not end the scan. */
const OLD_ENTRIES_BEFORE_STOP = 50

/**
 * Transcript lines stamped at or after `sinceMs`, oldest first, ignoring the session boundary.
 * Reads backwards from the end and stops at older entries, so the cost follows recent activity
 * and not file size: transcripts reach hundreds of megabytes, and the daemon reads them often.
 */
export async function readTranscriptLinesSince(
  transcriptPath: string,
  sinceMs: number
): Promise<string[]> {
  const recent: string[] = []
  let oldInARow = 0
  try {
    const file = Bun.file(transcriptPath)
    const { size } = await file.stat()
    for await (const line of reverseJsonlLines(file, size)) {
      const entry = tryParseJsonLine(line) as { timestamp?: string } | undefined
      const at = Date.parse(entry?.timestamp ?? "")
      if (!Number.isFinite(at)) continue
      if (at >= sinceMs) {
        recent.push(line)
        oldInARow = 0
      } else if (++oldInARow >= OLD_ENTRIES_BEFORE_STOP) break
    }
  } catch {
    return []
  }
  return recent.reverse()
}
