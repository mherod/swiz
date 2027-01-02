/**
 * Shared /tmp path builders for sentinel, lock, and log files.
 * Keep all filenames centralized so hooks/commands stay consistent.
 */

import { tmpdir } from "node:os"

export const TMP_ROOT = tmpdir()
export const PUBLIC_TMP_ROOT = "/tmp"

/** Sanitized incoming dispatch captures (raw bytes require `SWIZ_CAPTURE_INCOMING_RAW=1`). */
export const SWIZ_INCOMING_ROOT = `${PUBLIC_TMP_ROOT}/swiz-incoming`

/** Shared by the launchd-owned MCP daemon and the approved CLI's different TMPDIRs. */
export function swizBoomerangRoot(uid: number): string {
  return `${PUBLIC_TMP_ROOT}/swiz-boomerang-${uid}`
}

/** launchd and the CLI may use different TMPDIRs. The directory must be owner-only. */
export function swizBunComparisonRoot(uid: number): string {
  return `${PUBLIC_TMP_ROOT}/swiz-bun-comparisons-${uid}`
}

export function swizDispatchLogPath(): string {
  return `${TMP_ROOT}/swiz-dispatch.log`
}

/** Exists only while a cached standalone Codex hook waits for its plugin peer. */
export function codexDispatchPairDir(digest: string): string {
  return `${TMP_ROOT}/swiz-codex-pair-${digest}`
}

/**
 * Cross-process circuit-breaker marker for the daemon on `port`. A dispatch
 * client that times out writes the time here so later clients skip the daemon
 * instead of each waiting out the same hang.
 */
export function swizDaemonCircuitPath(port: number): string {
  return `${TMP_ROOT}/swiz-daemon-circuit-${port}`
}

export function swizHookCooldownPath(key: string): string {
  return `${TMP_ROOT}/swiz-hook-cooldown-${key}.timestamp`
}

export function swizPushCooldownSentinelPath(repoKey: string): string {
  return `${TMP_ROOT}/swiz-push-cooldown-${repoKey}.timestamp`
}

export function swizUpstreamSyncDriftCooldownPath(repoKey: string): string {
  return `${TMP_ROOT}/swiz-upstream-sync-drift-${repoKey}.timestamp`
}

export function taskListSyncSentinelPath(sessionId: string): string {
  // Fixed public root: this sentinel is written and read from both the launchd
  // daemon (no TMPDIR → tmpdir() is /tmp) and CLI-local dispatch processes
  // (user TMPDIR → /var/folders/…/T). A tmpdir()-relative path lets the writer
  // and reader disagree when dispatch flaps between the two, which turns the
  // canonical TaskList staleness gate into an unclearable deny loop.
  return `${PUBLIC_TMP_ROOT}/swiz-tasklist-sync-${sessionId}.timestamp`
}

export function stopGitPushPromptedFlagPath(safeSession: string): string {
  return `${TMP_ROOT}/stop-git-push-prompted-${safeSession}.flag`
}

export function stopLockfileDriftBlockedFlagPath(sessionId: string): string {
  return `${TMP_ROOT}/stop-lockfile-drift-blocked-${sessionId}.flag`
}

export function stopPersonalRepoIssuesCooldownPath(key: string): string {
  return `${TMP_ROOT}/stop-personal-repo-issues-${key}.cooldown`
}

export function speakLockPath(sessionId: string): string {
  return `${TMP_ROOT}/speak-lock-${sessionId}.lock`
}

export function speakPositionPath(sessionId: string): string {
  return `${TMP_ROOT}/speak-pos-${sessionId}.txt`
}

export function speakCooldownPath(sessionId: string): string {
  return `${TMP_ROOT}/speak-cooldown-${sessionId}.timestamp`
}

export function claudeTaskOutputPath(uid: number, cwdKey: string, taskId: string): string {
  return `${TMP_ROOT}/claude-${uid}/${cwdKey}/tasks/${taskId}.output`
}

/** Claude Code's folder for task output and session scratchpads. A wildcard can replace the user ID. */
const CLAUDE_TEMP_PATH_RE = /^(?:\/private)?\/tmp\/claude-(?:\d+|[^/]*[*?[][^/]*)(?:\/|$)/i
const CLAUDE_TEMP_MENTION_RE = /(?:\/private)?\/tmp\/claude-\d+(?![\w-])/i

/** Expects an absolute path. On macOS `/tmp` links to `/private/tmp`, so both spellings match. */
export function isClaudeTempPath(path: string): boolean {
  return CLAUDE_TEMP_PATH_RE.test(path)
}

/** Whether text, such as a script, names a path in Claude Code's temp folder. */
export function mentionsClaudeTemp(text: string): boolean {
  return CLAUDE_TEMP_MENTION_RE.test(text)
}

export function swizPushResultPath(repoKey: string): string {
  return `${TMP_ROOT}/swiz-push-result-${repoKey}.json`
}

export function swizEmergencyBypassPath(repoKey: string): string {
  return `${TMP_ROOT}/swiz-emergency-bypass-${repoKey}.json`
}

export function skillRequirementCooldownPath(
  safeSession: string,
  safeAgent: string,
  safeSkill: string
): string {
  return `${TMP_ROOT}/swiz-skill-requirement-${safeSession}-${safeAgent}-${safeSkill}.timestamp`
}

export function swizPseudoHookLogPath(): string {
  return `${TMP_ROOT}/swiz-pseudohooks.log`
}

export function stopIncompleteTasksLogPath(): string {
  return `${TMP_ROOT}/swiz-logging.log`
}

export function stopAutoContSuggestionsPath(safeSession: string): string {
  return `${TMP_ROOT}/swiz-stop-suggestions-${safeSession}.json`
}

/**
 * Heartbeat sentinel refreshed by the `swiz mcp` drain loop while a channel
 * consumer is connected for a given project. PostToolUse auto-steer checks
 * the mtime to decide whether MCP is live for this project and should be
 * allowed to drain `next_turn` requests instead of the AppleScript path.
 */
export function swizMcpChannelHeartbeatPath(projectKey: string): string {
  return `${TMP_ROOT}/swiz-mcp-channel-${projectKey}.heartbeat`
}

/**
 * JSON diagnostic snapshot written by the `swiz mcp` drain loop. Unlike the
 * heartbeat mtime, this records why the channel appears usable or degraded.
 */
export function swizMcpChannelStatusPath(projectKey: string): string {
  return `${TMP_ROOT}/swiz-mcp-channel-${projectKey}.status.json`
}

/** Safety fallback interval for the MCP channel auto-steer drain loop. */
export const SWIZ_MCP_CHANNEL_DRAIN_INTERVAL_MS = 5_000

/** MCP heartbeat freshness window. Must exceed the drain interval plus a margin. */
export const SWIZ_MCP_CHANNEL_HEARTBEAT_FRESH_MS = 15_000

/**
 * Notify sentinel touched by auto-steer producers to wake the MCP drain loop.
 * The loop watches this path with `fs.watch`; any mtime bump triggers an
 * immediate drain instead of waiting for the next poll tick.
 */
export function swizMcpChannelNotifyPath(projectKey: string): string {
  return `${TMP_ROOT}/swiz-mcp-channel-${projectKey}.notify`
}

/**
 * JSONL sink for messages sent back by the Claude session through the swiz
 * MCP `reply` tool. Producers append one JSON line per reply; consumers tail
 * the file. Kept in ~/.swiz so replies survive /tmp cleanup on reboot.
 */
export function swizMcpRepliesLogPath(home: string): string {
  return `${home}/.swiz/mcp-replies.jsonl`
}

/**
 * Cached PR baseline for mid-session drift detection.
 * Written on first check per session; compared on subsequent checks.
 */
export function midSessionPrBaselinePath(safeSession: string): string {
  return `${TMP_ROOT}/swiz-mid-session-pr-baseline-${safeSession}.json`
}

/**
 * Sentinel touched when a ceremony skill (e.g. /end-of-day) completes for a
 * given date. The stop hook reads the mtime to decide whether the ceremony has
 * run today before blocking the session.
 *
 * @param skill - short skill name, e.g. "end-of-day"
 * @param date  - ISO date string, e.g. "2026-05-03"
 */
export function swizCeremonyDayFlagPath(skill: string, date: string): string {
  return `${TMP_ROOT}/swiz-ceremony-${skill}-${date}.flag`
}

/**
 * Directory for caching GitHub API fallback responses.
 * Respects SWIZ_GH_CACHE_DIR environment override.
 */
export function swizGhCacheDir(): string {
  return process.env.SWIZ_GH_CACHE_DIR || `${TMP_ROOT}/swiz-gh-cache`
}

/**
 * Temp markdown body file used when filing follow-up issues automatically.
 * Takes a timestamp parameter for deterministic testing.
 */
export function swizFollowUpIssueBodyPath(stamp: number | string): string {
  return `${TMP_ROOT}/swiz-follow-up-${stamp}.md`
}
