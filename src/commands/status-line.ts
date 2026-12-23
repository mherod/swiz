// Status line for Claude Code — outputs a rich ANSI-colored status bar.
// Receives a JSON object via stdin with model, workspace, context window, and cost info.
// Uses time-based rainbow cycling so colors shift on each render.

import { mkdir } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { debugLog } from "../debug.ts"
import { detectCiProviders } from "../detect.ts"
import {
  ensureGitExclude,
  type GitBranchStatus,
  getGitBranchStatus,
  getRepoSlug,
  git,
} from "../git-helpers.ts"
import { complianceBaselineWantedLevel, standingWantedLevel } from "../infractions.ts"
import { getIssueStoreReader } from "../issue-store.ts"
import type { PrBranchDetail } from "../pr-branch-detail.ts"
import { projectKeyFromCwd } from "../project-key.ts"
import {
  DEFAULT_SETTINGS,
  type EffectiveSwizSettings,
  getEffectiveSwizSettings,
  type ProjectState,
  readProjectSettings,
  readProjectState,
  readSwizSettings,
} from "../settings.ts"
import { compactSkillLabels, pluginNamesFromSkills } from "../skill-usage.ts"
import { SKILL_WINDOW_MAX_SKILLS } from "../skill-utils.ts"
import { findTaskStoreForSession } from "../task-roots.ts"
import { isIncompleteTaskStatus } from "../tasks/task-recovery.ts"
import { readTasksAcrossStores } from "../tasks/task-repository.ts"
import { findAllProviderSessions } from "../transcript-sessions.ts"
import {
  CURRENT_SESSION_USAGE_MAX_AGE_MS,
  collectCurrentSessionUsageEvents,
  filterRecentCurrentSessionUsageEvents,
} from "../transcript-summary.ts"
import type { Command } from "../types.ts"
import {
  type ExecutionStatsSummary,
  type ProjectExecutionStats,
  readProjectExecutionStats,
} from "../utils/execution-stats.ts"
import {
  type ProjectFileOwnershipSummary,
  resolveProjectFileOwnershipSummary,
} from "../utils/session-file-ownership.ts"
import { readSessionLines, readTranscriptLinesSince } from "../utils/transcript.ts"
import type { SerializedDaemonMetrics } from "./daemon/cache/metrics.ts"
import { getDaemonPort } from "./daemon/daemon-admin.ts"

interface StatusLineInput {
  model?: { display_name?: string }
  workspace?: { current_dir?: string }
  context_window?: { used_percentage?: number; current_usage?: number }
  cost?: { total_cost_usd?: number; total_duration_ms?: number }
  session_id?: string
  agent?: { name?: string }
  vim?: { mode?: string }
}

import { BOLD, DIM, RESET as R } from "../ansi.ts"

type FetchStatus = "ok" | "stale" | "error"

export interface WarmStatusLineSnapshot {
  shortCwd: string
  gitInfo: string
  gitBranch: string
  activeSegments: string[]
  /** When true (CI disabled), the status line must not render CI — even if ciState was populated. */
  ignoreCi?: boolean
  ciState?: GitHubCiState
  ciLabel?: string
  issueCount: number | null
  prCount: number | null
  fetchStatus: FetchStatus
  reviewDecision: string
  commentCount: number
  projectState: ProjectState | null
  settingsParts: string[]
  taskCounts?: TaskCounts | null
  complianceDurationLabel?: string | null
  /** Raw seconds the current compliance state has been maintained. Used to upgrade 👍→👏 after 2 minutes. */
  complianceDurationSeconds?: number | null
  /** Compliance-derived baseline of the GTA wanted level, computed daemon-side. Infractions are layered on top locally. */
  wantedLevel?: number | null
  /** Provider session path resolved while the snapshot was computed. */
  sessionPath?: string | null
  /** Transcript-derived wanted level captured with the warm snapshot. */
  infractionWantedLevel?: number | null
  activeSkills?: string[] | null
  /** Distinct files read in the last minute. Undefined when the snapshot predates this field. */
  readsPerMinute?: number | null
  /** Owning sessions and owned/unowned totals for the project's dirty files. Null when unknown. */
  fileOwnership?: ProjectFileOwnershipSummary | null
  /** True when the daemon's upstream sync hasn't succeeded for this project in over 10 minutes. Null/undefined when unknown (non-daemon path). */
  issueSyncStale?: boolean | null
  /** Average test/lint/typecheck execution times. Null when no runs recorded. */
  execStats?: ProjectExecutionStats | null
  /** Pending auto-steer messages queued for this session, by trigger. Null when none or unknown. */
  queuedSteers?: QueuedSteerCounts | null
}

interface SessionStatusSnapshotDependencies {
  findSessions: typeof findAllProviderSessions
  readLines: typeof readSessionLines
  readRecentLines: typeof readRecentTranscriptLines
}

/**
 * Lines from the skill window, which also covers the read rate's last minute. Ignores
 * compaction, and never loads the rest: this runs on every refresh of every session.
 */
export function readRecentTranscriptLines(transcriptPath: string): Promise<string[]> {
  return readTranscriptLinesSince(transcriptPath, Date.now() - CURRENT_SESSION_USAGE_MAX_AGE_MS)
}

/**
 * Skills used recently, newest first, for display only. Hosts carry invoked skills across compaction, so this
 * takes lines from past the boundary. Skill gates deliberately do not: they want the skill loaded again.
 * Only age limits the list, because tool results count as turns and a busy session makes dozens.
 */
export function displayedSkills(recentLines: string[]): string[] {
  const events = filterRecentCurrentSessionUsageEvents(recentLines, { maxTurns: Infinity })
  const skills = events.filter((e) => e.kind === "skill").map((e) => e.value)
  return [...new Set(skills.reverse())]
}

const DEFAULT_SESSION_STATUS_DEPENDENCIES: SessionStatusSnapshotDependencies = {
  findSessions: findAllProviderSessions,
  readLines: readSessionLines,
  readRecentLines: readRecentTranscriptLines,
}

export async function computeSessionStatusSnapshot(
  cwd: string,
  sessionId: string | null | undefined,
  dependencies: SessionStatusSnapshotDependencies = DEFAULT_SESSION_STATUS_DEPENDENCIES
): Promise<{
  sessionPath: string | null
  activeSkills: string[] | null
  infractionWantedLevel: number | null
  readsPerMinute: number | null
}> {
  const empty = {
    sessionPath: null,
    activeSkills: null,
    infractionWantedLevel: null,
    readsPerMinute: null,
  }
  try {
    const sessions = await dependencies.findSessions(cwd)
    const session = sessionId
      ? sessions.find((candidate) => candidate.id === sessionId)
      : sessions[0]
    if (!session?.path) return empty
    const [lines, recentLines] = await Promise.all([
      dependencies.readLines(session.path).catch(() => null),
      dependencies.readRecentLines(session.path).catch(() => null),
    ])
    return {
      sessionPath: session.path,
      activeSkills: recentLines ? displayedSkills(recentLines) : null,
      infractionWantedLevel: lines ? standingWantedLevel(lines).wantedLevel : null,
      readsPerMinute: recentLines ? computeReadsPerMinute(recentLines, Date.now(), cwd) : null,
    }
  } catch {
    return empty
  }
}

const READ_WINDOW_MS = 60_000

/**
 * Number of distinct files read in the 60 seconds before `nowMs`. Read tools record absolute
 * paths and shell commands usually relative ones, so paths are resolved against `cwd` before
 * deduping — the same file read both ways counts once.
 */
export function computeReadsPerMinute(
  lines: string[],
  nowMs: number = Date.now(),
  cwd: string = process.cwd()
): number {
  const files = new Set<string>()
  for (const event of collectCurrentSessionUsageEvents(lines)) {
    if (event.kind !== "read-file" || !event.timestamp) continue
    const ms = Date.parse(event.timestamp)
    if (ms > nowMs - READ_WINDOW_MS && ms <= nowMs) files.add(resolve(cwd, event.value))
  }
  return files.size
}

/** e.g. `📖 6/min`; empty when unknown or nothing was read in the last minute. */
export function formatReadRateSegment(readsPerMinute: number | null | undefined): string {
  if (typeof readsPerMinute !== "number" || readsPerMinute <= 0) return ""
  return `\x1b[96m📖 ${readsPerMinute}${R}${DIM}/min${R}`
}

/**
 * e.g. `👥 2 sessions · 5 owned · 3 unowned`; zero counts are omitted, and the segment is empty
 * when ownership is unknown or the tree is clean.
 */
export function formatFileOwnershipSegment(
  summary: ProjectFileOwnershipSummary | null | undefined
): string {
  if (!summary || summary.owned + summary.unowned === 0) return ""
  const parts: string[] = []
  if (summary.sessions > 0) {
    const sessionLabel = summary.sessions === 1 ? "session" : "sessions"
    const sessionColor = summary.sessions > 1 ? "\x1b[93m" : "\x1b[96m"
    parts.push(`${sessionColor}👥 ${summary.sessions}${R} ${DIM}${sessionLabel}${R}`)
  }
  if (summary.owned > 0) parts.push(`\x1b[92m${summary.owned}${R} ${DIM}owned${R}`)
  if (summary.unowned > 0) parts.push(`\x1b[93m${summary.unowned}${R} ${DIM}unowned${R}`)
  return parts.join(` ${DIM}·${R} `)
}

type GitHubCiState = "success" | "pending" | "failure" | "neutral" | "none"

export interface QueuedSteerCounts {
  total: number
  /** Pending count per trigger, e.g. { next_turn: 2, after_commit: 1 }. */
  byTrigger: Record<string, number>
}

/** Count pending auto-steer messages for this session from the local SQLite queue. */
async function readQueuedSteerCounts(
  sessionId: string | null | undefined
): Promise<QueuedSteerCounts | null> {
  if (!sessionId) return null
  try {
    const { sanitizeSessionId } = await import("../session-id.ts")
    const safeSession = sanitizeSessionId(sessionId)
    if (!safeSession) return null
    const { getAutoSteerStore } = await import("../auto-steer-store.ts")
    const pending = getAutoSteerStore().listPending(safeSession)
    if (pending.length === 0) return null
    const byTrigger: Record<string, number> = {}
    for (const req of pending) {
      byTrigger[req.trigger] = (byTrigger[req.trigger] ?? 0) + 1
    }
    return { total: pending.length, byTrigger }
  } catch {
    return null
  }
}

/** e.g. `⤳ 3 (2 next_turn, 1 after_commit)`; empty when nothing queued. */
export function formatQueuedSteersSegment(queued: QueuedSteerCounts | null | undefined): string {
  if (!queued || queued.total <= 0) return ""
  const breakdown = Object.entries(queued.byTrigger)
    .map(([trigger, count]) => `${count} ${trigger}`)
    .join(", ")
  const color = queued.total >= 3 ? "\x1b[93m" : "\x1b[96m"
  return `${color}⤳ ${queued.total}${R} ${DIM}(${breakdown})${R}`
}

interface StatusLineDaemonMetrics {
  uptimeHuman: string
  totalDispatches: number
}

interface StatusLineRenderSettings {
  activeSegments: string[]
  ci: boolean
  settingsParts: string[]
}

interface GitHubCiRun {
  databaseId?: number
  status: string
  conclusion: string
  workflowName: string
  createdAt: string
  event: string
}

const DAEMON_PORT = getDaemonPort()
const DAEMON_ORIGIN = process.env.SWIZ_DAEMON_ORIGIN ?? `http://127.0.0.1:${DAEMON_PORT}`

// 256-color foreground: \x1b[38;5;Nm
const fg256 = (n: number) => `\x1b[38;5;${n}m`

// Rainbow palette — bright values only (≥118), all readable on dark terminals
const RAINBOW = [
  196,
  202,
  208,
  214,
  220,
  226, // red → yellow
  190,
  154,
  118, // yellow → green
  46,
  47,
  48,
  49,
  50,
  51, // green → cyan
  123,
  122,
  121,
  120, // cyan (bright)
  159,
  195,
  189,
  183,
  177,
  171, // cyan → magenta (bright)
  165,
  201,
  200,
  199,
  198,
  197, // magenta → red
]
const RL = RAINBOW.length

// Narrow window: spread characters across at most 6 palette steps
const WINDOW = 6

function rainbowStr(str: string, startIdx = 0, timeOffset: number): string {
  let out = ""
  for (let i = 0; i < str.length; i++) {
    out += fg256(RAINBOW[(timeOffset + ((startIdx + i) % WINDOW)) % RL]!) + str[i] + R
  }
  return out
}

function colorForPct(pct: number): string {
  if (pct >= 90) return "\x1b[91m" // brightRed
  if (pct >= 75) return "\x1b[93m" // brightYellow
  if (pct >= 50) return "\x1b[33m" // yellow
  return "\x1b[92m" // brightGreen
}

function progressBar(pct: number, width = 20, stats?: ContextStats | null): string {
  const cur = Math.round((pct / 100) * width)
  const color = colorForPct(pct)
  if (stats && stats.minPct !== stats.maxPct) {
    const minPos = Math.round((stats.minPct / 100) * width)
    const maxPos = Math.round((stats.maxPct / 100) * width)
    let out = ""
    for (let i = 0; i < width; i++) {
      if (i < cur) {
        out += `${color}█${R}`
      } else if (i >= minPos && i <= maxPos) {
        out += `${DIM}▒${R}`
      } else {
        out += `${DIM}░${R}`
      }
    }
    return out
  }
  return `${color}${"█".repeat(cur)}${DIM}${"░".repeat(width - cur)}${R}`
}

function shortenPath(dir: string): string {
  return basename(dir)
}

type GitDetailDef = [field: keyof GitBranchStatus, color: string, symbol: string]

const GIT_DETAIL_DEFS: GitDetailDef[] = [
  ["ahead", "\x1b[94m", "↑"],
  ["behind", "\x1b[95m", "↓"],
  ["staged", "\x1b[92m", "+"],
  ["unstaged", "\x1b[93m", "~"],
  ["untracked", "\x1b[96m", "?"],
  ["conflicts", "\x1b[91m", "!"],
  ["stash", "\x1b[35m", "$"],
]

function buildGitDetails(status: GitBranchStatus): string[] {
  const details: string[] = []
  for (const [field, color, symbol] of GIT_DETAIL_DEFS) {
    const count = status[field]
    if (typeof count === "number" && count > 0) details.push(`${color}${symbol}${count}${R}`)
  }
  if (details.length === 0 && status.changedFallback > 0) {
    details.push(`${DIM}${status.changedFallback}~${R}`)
  }
  return details
}

function isDirtyBranch(status: GitBranchStatus): boolean {
  return (
    status.staged > 0 ||
    status.unstaged > 0 ||
    status.untracked > 0 ||
    status.conflicts > 0 ||
    status.changedFallback > 0
  )
}

/** Format raw git branch status into ANSI-colored info string for the status line. */
function formatGitBranchInfo(status: GitBranchStatus): { branch: string; info: string } {
  const dirty = isDirtyBranch(status)
  const branchColor = status.conflicts > 0 ? "\x1b[91m" : dirty ? "\x1b[93m" : "\x1b[92m"
  const icon = status.conflicts > 0 ? "!" : dirty ? "±" : "✦"
  const details = buildGitDetails(status)
  const detailsStr = details.length ? ` ${details.join(" ")}` : ""
  return { branch: status.branch, info: `${branchColor}${icon} ${status.branch}${R}${detailsStr}` }
}

async function getGitBranchAndInfo(cwd: string): Promise<{ branch: string; info: string }> {
  const status = await getGitBranchStatus(cwd)
  if (!status) return { branch: "", info: "" }
  return formatGitBranchInfo(status)
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(0)}k`
  return `${tokens}`
}

function formatVimMode(mode: string): string {
  switch (mode.toUpperCase()) {
    case "NORMAL":
      return `${BOLD}\x1b[94m[N]${R}`
    case "INSERT":
      return `${BOLD}\x1b[92m[I]${R}`
    case "VISUAL":
      return `${BOLD}\x1b[93m[V]${R}`
    case "REPLACE":
      return `${BOLD}\x1b[91m[R]${R}`
    default: {
      const c = mode.charAt(0).toUpperCase()
      return `${DIM}[${c}]${R}`
    }
  }
}

function formatTime(): string {
  const now = new Date()
  const hours = String(now.getHours()).padStart(2, "0")
  const mins = String(now.getMinutes()).padStart(2, "0")
  const secs = String(now.getSeconds()).padStart(2, "0")
  return `${hours}:${mins}:${secs}`
}

function colorForCount(count: number, medium: number, high: number): string {
  if (count >= high) return "\x1b[91m"
  if (count >= medium) return "\x1b[93m"
  if (count > 0) return "\x1b[92m"
  return DIM
}

export function formatCountSegment(
  count: number,
  singular: string,
  plural: string,
  medium: number,
  high: number
): string | null {
  if (count === 0) return null
  const color = colorForCount(count, medium, high)
  const label = count === 1 ? singular : plural
  return `${color}${count} ${label}${R}`
}

export function formatProjectState(state: ProjectState | null | undefined): string | null {
  if (!state) return null
  switch (state) {
    case "planning":
      return `\x1b[96m${state}${R}`
    case "developing":
      return `\x1b[92m${state}${R}`
    case "reviewing":
      return `\x1b[93m${state}${R}`
    case "addressing-feedback":
      return `\x1b[95m${state}${R}`
  }
}

function normalizeCiLabel(raw: string | null | undefined): string {
  return (raw ?? "").replaceAll("_", " ")
}

function isActiveCiRun(run: GitHubCiRun): boolean {
  return run.status === "in_progress" || run.status === "queued"
}

function isFailingCiRun(run: GitHubCiRun): boolean {
  return (
    run.status === "completed" &&
    (run.conclusion === "failure" ||
      run.conclusion === "timed_out" ||
      run.conclusion === "action_required")
  )
}

/**
 * Recency comparison for CI runs. The SQLite-served branch-CI shape blanks
 * `createdAt` (stored as ""), so a plain string compare degenerates to
 * first-element-wins. Fall back to `databaseId` (a monotonic run id) whenever
 * either `createdAt` is empty so the newest run is still selected on both the
 * store-served and daemon-served paths. Returns true if `candidate` is newer.
 */
function isNewerCiRun(candidate: GitHubCiRun, existing: GitHubCiRun): boolean {
  if (candidate.createdAt && existing.createdAt) {
    return candidate.createdAt > existing.createdAt
  }
  return (candidate.databaseId ?? 0) > (existing.databaseId ?? 0)
}

function allCiRunsSucceeded(runs: GitHubCiRun[]): boolean {
  return (
    runs.length > 0 &&
    runs.every((run) => run.status === "completed" && run.conclusion === "success")
  )
}

function classifyLatestRuns(
  latestRuns: GitHubCiRun[]
): { state: GitHubCiState; label: string } | null {
  const activeCount = latestRuns.filter(isActiveCiRun).length
  const failingCount = latestRuns.filter(isFailingCiRun).length
  const allSucceeded = allCiRunsSucceeded(latestRuns)
  const latestRun = latestRuns.reduce<GitHubCiRun | null>(
    (latest, run) => (!latest || isNewerCiRun(run, latest) ? run : latest),
    null
  )

  if (activeCount > 0) {
    return { state: "pending", label: activeCount === 1 ? "running" : `${activeCount} running` }
  }
  if (failingCount > 0) {
    return { state: "failure", label: failingCount === 1 ? "failed" : `${failingCount} failed` }
  }
  if (allSucceeded) {
    return { state: "success", label: "passing" }
  }
  if (!latestRun) return null
  const label =
    latestRun.status === "completed"
      ? normalizeCiLabel(latestRun.conclusion || "completed")
      : normalizeCiLabel(latestRun.status || "unknown")
  return { state: "neutral", label }
}

function shouldIgnoreCiRun(run: GitHubCiRun): boolean {
  return run.event === "dynamic" || run.event === "workflow_run"
}

/**
 * The store-served shape blanks workflowName, so unnamed runs can't be told apart by
 * workflow. They share one slot so the newest run decides — keeping each unnamed run
 * separately let an old cancelled run stop a newer success from reading as passing.
 */
function ciWorkflowKey(run: GitHubCiRun): string {
  return run.workflowName || "\0unnamed"
}

export function summarizeGitHubCiRuns(
  runs: GitHubCiRun[] | null | undefined
): { state: GitHubCiState; label: string } | null {
  if (!Array.isArray(runs) || runs.length === 0) return null
  const latest = new Map<string, GitHubCiRun>()
  for (const run of runs) {
    if (shouldIgnoreCiRun(run)) continue
    const key = ciWorkflowKey(run)
    const existing = latest.get(key)
    if (!existing || isNewerCiRun(run, existing)) {
      latest.set(key, run)
    }
  }
  if (latest.size === 0) return null
  return classifyLatestRuns([...latest.values()])
}

const CI_STATE_FORMAT: Record<string, { color: string; icon: string; fallback: string }> = {
  success: { color: `${BOLD}\x1b[92m`, icon: "✔", fallback: "passing" },
  pending: { color: "\x1b[93m", icon: "⏳", fallback: "running" },
  failure: { color: "\x1b[91m", icon: "✗", fallback: "failed" },
  neutral: { color: DIM, icon: "○", fallback: "unknown" },
}

export function formatGitHubCiSegment(
  state: GitHubCiState | null | undefined,
  label: string | null | undefined
): string {
  if (!state || state === "none") return ""
  const fmt = CI_STATE_FORMAT[state]
  if (!fmt) return ""
  return `${fmt.color}${fmt.icon} ${label || fmt.fallback}${R}`
}

// Keys with dedicated indicators — excluded from the catch-all count.
const COVERED_SETTING_KEYS = new Set([
  "autoContinue",
  "ambitionMode",
  "speak",
  "collaborationMode",
  "prMergeMode",
  "pushGate",
  "strictNoDirectMain",
  "sandboxedEdits",
  "ci",
])

// Keys that cannot be compared with simple equality (arrays, objects, metadata).
const UNCOUNTABLE_SETTING_KEYS = new Set(["statusLineSegments", "sessions", "source"])

type BooleanFlagDef = [key: keyof EffectiveSwizSettings, onLabel: string, offLabel: string]

const BOOLEAN_FLAGS: BooleanFlagDef[] = [
  ["autoContinue", `\x1b[92m⟳ auto:on${R}`, `\x1b[90m⟳ auto:off${R}`],
  ["speak", `\x1b[96m🔊 narrator${R}`, `\x1b[90m🔇 narrator${R}`],
  ["prMergeMode", `\x1b[92m🔀 pr-merge:on${R}`, `\x1b[90m🔀 pr-merge:off${R}`],
  ["pushGate", `\x1b[93m🚧 push-gate:on${R}`, `\x1b[90m🚧 push-gate:off${R}`],
  ["strictNoDirectMain", `\x1b[91m🛡 direct-main:off${R}`, `\x1b[90m🛡 direct-main:on${R}`],
  ["sandboxedEdits", `\x1b[92m🧪 sandbox:on${R}`, `\x1b[93m🧪 sandbox:off${R}`],
  ["ci", `\x1b[92m✔ ci${R}`, `\x1b[90m⏭ ci:off${R}`],
]

const AMBITION_LABELS: Record<string, string> = {
  aggressive: `\x1b[93m⚡ aggressive${R}`,
  creative: `\x1b[95m✦ creative${R}`,
  reflective: `\x1b[96m🪞 reflective${R}`,
}

const COLLAB_LABELS: Record<string, string> = {
  team: `\x1b[95m🤝 team${R}`,
  solo: `\x1b[94m👤 solo${R}`,
  "relaxed-collab": `\x1b[93m🔀 relaxed-collab${R}`,
}

function collectBooleanFlags(effective: EffectiveSwizSettings, parts: string[]): void {
  for (const [key, onLabel, offLabel] of BOOLEAN_FLAGS) {
    if (effective[key] !== DEFAULT_SETTINGS[key as keyof typeof DEFAULT_SETTINGS]) {
      parts.push(effective[key] ? onLabel : offLabel)
    }
  }
}

function countExtraNonDefaults(effective: EffectiveSwizSettings): number {
  let count = 0
  for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof typeof DEFAULT_SETTINGS>) {
    if (COVERED_SETTING_KEYS.has(key) || UNCOUNTABLE_SETTING_KEYS.has(key)) continue
    if (effective[key as keyof EffectiveSwizSettings] !== DEFAULT_SETTINGS[key]) count++
  }
  return count
}

export function buildSettingsFlags(effective: EffectiveSwizSettings | null): string[] {
  if (!effective) return []
  const parts: string[] = []

  const ambitionLabel = AMBITION_LABELS[effective.ambitionMode]
  if (ambitionLabel) parts.push(ambitionLabel)

  const collabLabel = COLLAB_LABELS[effective.collaborationMode]
  if (collabLabel) parts.push(collabLabel)

  collectBooleanFlags(effective, parts)

  const extra = countExtraNonDefaults(effective)
  if (extra > 0) parts.push(`\x1b[90m+${extra} cfg${R}`)

  return parts
}

function joinGroups(groups: Array<string | null | undefined>): string {
  return groups.filter(Boolean).join(` ${DIM}│${R} `)
}

// ── IssueStore-backed cache helpers ──────────────────────────────────────────
//
// Read-only views over the shared SQLite IssueStore (populated out-of-band by
// the daemon's upstream sync). These helpers do NOT fetch from `gh` or upsert on
// a miss — a cold/stale store simply yields empty results, and the status line
// renders without the GitHub segment until the daemon's next sync fills it.

/** 1 hour — serve stale data rather than showing nothing when API is down. */
const STALE_TTL_MS = 60 * 60 * 1000

interface FetchResult<T> {
  data: T[]
  status: FetchStatus
}

async function fetchIssuesViaStore(repo: string, _cwd: string): Promise<FetchResult<unknown>> {
  const reader = getIssueStoreReader()
  const cached = await reader.listIssues(repo, STALE_TTL_MS)
  return { data: cached, status: "ok" }
}

async function fetchPrsViaStore(repo: string, _cwd: string): Promise<FetchResult<unknown>> {
  const reader = getIssueStoreReader()
  const cached = await reader.listPullRequests(repo, STALE_TTL_MS)
  return { data: cached, status: "ok" }
}

async function fetchPrDetailViaStore(
  repo: string,
  branch: string,
  _cwd: string
): Promise<PrBranchDetail | null> {
  const reader = getIssueStoreReader()
  return reader.getPrBranchDetail<PrBranchDetail>(repo, branch)
}

async function fetchCiRunsViaStore(
  repo: string,
  branch: string,
  _cwd: string
): Promise<GitHubCiRun[] | null> {
  const reader = getIssueStoreReader()
  return reader.getCiBranchRuns<GitHubCiRun>(repo, branch)
}

// ── Per-project context usage extremes ─────────────────────────────────────

interface ContextStats {
  minPct: number
  maxPct: number
}

export function getContextStatsPath(cwd: string): string {
  return join(cwd, ".swiz", "context-stats.json")
}

function parseContextStats(raw: string): ContextStats | null {
  try {
    const obj = JSON.parse(raw) as { minPct?: number; maxPct?: number } | null
    if (
      typeof obj?.minPct === "number" &&
      typeof obj?.maxPct === "number" &&
      obj.minPct > 0 &&
      obj.maxPct > 0
    ) {
      return { minPct: obj.minPct, maxPct: obj.maxPct }
    }
    return null
  } catch {
    return null
  }
}

async function readContextStatsFromPath(path: string): Promise<ContextStats | null> {
  const file = Bun.file(path)
  if (!(await file.exists())) return null
  return parseContextStats(await file.text())
}

export async function readContextStats(cwd: string): Promise<ContextStats | null> {
  return readContextStatsFromPath(getContextStatsPath(cwd))
}

export async function updateContextStats(cwd: string, pct: number): Promise<ContextStats | null> {
  const statsPath = getContextStatsPath(cwd)
  const existing = await readContextStatsFromPath(statsPath)
  if (pct <= 0) return existing
  if (existing && pct >= existing.minPct && pct <= existing.maxPct) return existing

  const stats: ContextStats = existing
    ? { minPct: Math.min(existing.minPct, pct), maxPct: Math.max(existing.maxPct, pct) }
    : { minPct: pct, maxPct: pct }
  try {
    await mkdir(join(cwd, ".swiz"), { recursive: true })
    await Bun.write(statsPath, `${JSON.stringify(stats, null, 2)}\n`)
    await ensureGitExclude(cwd, ".swiz/")
  } catch {
    // Non-fatal — status line continues without persisted stats
  }
  return stats
}

function activeSegmentsFromEffective(effective: EffectiveSwizSettings | null): string[] {
  return effective?.statusLineSegments ?? []
}

async function resolveStatusLineRenderSettings(
  cwd: string,
  sessionId: string | null | undefined
): Promise<StatusLineRenderSettings | null> {
  const [swizSettings, projectSettings] = await Promise.all([
    readSwizSettings().catch(() => null),
    readProjectSettings(cwd).catch(() => null),
  ])

  if (!swizSettings) return null

  const effective = getEffectiveSwizSettings(swizSettings, sessionId ?? null, projectSettings)
  return {
    activeSegments: activeSegmentsFromEffective(effective),
    ci: effective.ci,
    settingsParts: buildSettingsFlags(effective),
  }
}

function applyRenderSettingsToSnapshot(
  snapshot: WarmStatusLineSnapshot,
  renderSettings: StatusLineRenderSettings | null
): WarmStatusLineSnapshot {
  if (!renderSettings) return snapshot
  return {
    ...snapshot,
    activeSegments: renderSettings.activeSegments,
    ignoreCi: !renderSettings.ci,
    settingsParts: renderSettings.settingsParts,
  }
}

interface GhFetchNeeds {
  pr: boolean
  backlog: boolean
  ci: boolean
}

function computeSegmentNeeds(activeSegments: string[]): GhFetchNeeds {
  const seg = (name: string) => activeSegments.length === 0 || activeSegments.includes(name)
  return { pr: seg("pr"), backlog: seg("backlog"), ci: seg("git") }
}

interface GhFetchResults {
  issueData: unknown[] | null
  prListData: unknown[] | null
  fetchStatus: FetchStatus
  prViewData: { reviewDecision?: string; comments?: unknown[] } | null
  ciData: GitHubCiRun[] | null
  projectState: ProjectState | null | undefined
}

/** Worst fetch status wins — error > stale > OK. */
function computeFetchStatus(
  issueResult: { status: FetchStatus } | null,
  prResult: { status: FetchStatus } | null
): FetchStatus {
  const statuses = [issueResult?.status, prResult?.status].filter(Boolean) as FetchStatus[]
  if (statuses.includes("error")) return "error"
  if (statuses.includes("stale")) return "stale"
  return "ok"
}

function conditionalFetch<T>(needed: boolean, fn: () => Promise<T>): Promise<T | null> {
  return needed ? fn() : Promise.resolve(null)
}

function buildGhFetchResults(
  issueResult: Awaited<ReturnType<typeof fetchIssuesViaStore>> | null,
  prResult: Awaited<ReturnType<typeof fetchPrsViaStore>> | null,
  prDetail: Awaited<ReturnType<typeof fetchPrDetailViaStore>> | null,
  ciData: GitHubCiRun[] | null,
  projectState: ProjectState | null
): GhFetchResults {
  return {
    issueData: issueResult?.data ?? null,
    prListData: prResult?.data ?? null,
    fetchStatus: computeFetchStatus(issueResult, prResult),
    prViewData: prDetail
      ? { reviewDecision: prDetail.reviewDecision, comments: new Array(prDetail.commentCount) }
      : null,
    ciData,
    projectState,
  }
}

async function fetchGhData(
  cwd: string,
  branch: string,
  needs: GhFetchNeeds
): Promise<GhFetchResults> {
  const repo = await getRepoSlug(cwd)
  const canFetchRepo = Boolean(repo)
  const canFetchBranch = canFetchRepo && Boolean(branch)

  const [issueResult, prResult, prDetail, ciData, projectState] = await Promise.all([
    conditionalFetch(needs.backlog && canFetchRepo, () => fetchIssuesViaStore(repo!, cwd)),
    conditionalFetch(needs.backlog && canFetchRepo, () => fetchPrsViaStore(repo!, cwd)),
    conditionalFetch(needs.pr && canFetchBranch, () => fetchPrDetailViaStore(repo!, branch, cwd)),
    conditionalFetch(needs.ci && canFetchBranch, () => fetchCiRunsViaStore(repo!, branch, cwd)),
    readProjectState(cwd),
  ])

  return buildGhFetchResults(issueResult, prResult, prDetail, ciData, projectState)
}

function extractGhCounts(gh: GhFetchResults) {
  return {
    issueCount: Array.isArray(gh.issueData) ? gh.issueData.length : null,
    prCount: Array.isArray(gh.prListData) ? gh.prListData.length : null,
    reviewDecision: gh.prViewData?.reviewDecision ?? "",
    commentCount: Array.isArray(gh.prViewData?.comments) ? gh.prViewData.comments.length : 0,
  }
}

/** Resolve the repo root (where the measure hooks write stats) and read exec stats. */
async function readExecStatsForCwd(cwd: string): Promise<ProjectExecutionStats | null> {
  const repoRoot = await git(["rev-parse", "--show-toplevel"], cwd).catch(() => "")
  return readProjectExecutionStats(repoRoot || cwd).catch(() => null)
}

function assembleSnapshot(options: {
  shortCwd: string
  gitResult: { branch: string; info: string }
  activeSegments: string[]
  gh: GhFetchResults
  effective: EffectiveSwizSettings | null
  taskCounts: TaskCounts | null
  activeSkills: string[] | null
  execStats: ProjectExecutionStats | null
  queuedSteers: QueuedSteerCounts | null
}): WarmStatusLineSnapshot {
  const {
    shortCwd,
    gitResult,
    activeSegments,
    gh,
    effective,
    taskCounts,
    activeSkills,
    execStats,
    queuedSteers,
  } = options
  const suppressCi = effective?.ci === false
  const ciSummary = suppressCi ? null : summarizeGitHubCiRuns(gh.ciData)
  return {
    shortCwd,
    gitInfo: gitResult.info,
    gitBranch: gitResult.branch,
    activeSegments,
    ignoreCi: suppressCi,
    ciState: ciSummary?.state ?? "none",
    ciLabel: ciSummary?.label ?? "",
    ...extractGhCounts(gh),
    fetchStatus: gh.fetchStatus,
    projectState: gh.projectState ?? null,
    settingsParts: buildSettingsFlags(effective),
    taskCounts,
    activeSkills,
    execStats,
    queuedSteers,
  }
}

export async function computeWarmStatusLineSnapshot(
  cwd: string,
  sessionId: string | null | undefined
): Promise<WarmStatusLineSnapshot> {
  const shortCwd = shortenPath(cwd)
  const [
    gitResult,
    swizSettings,
    projectSettings,
    ciProviders,
    sessionTasks,
    sessionStatus,
    execStats,
    queuedSteers,
    fileOwnership,
  ] = await Promise.all([
    getGitBranchAndInfo(cwd),
    readSwizSettings().catch(() => null),
    readProjectSettings(cwd).catch(() => null),
    detectCiProviders(cwd).catch(() => new Set()),
    sessionId ? readStatusLineSessionTasks(sessionId, cwd) : Promise.resolve([]),
    computeSessionStatusSnapshot(cwd, sessionId),
    readExecStatsForCwd(cwd),
    readQueuedSteerCounts(sessionId),
    resolveProjectFileOwnershipSummary(cwd),
  ])

  const effective = swizSettings
    ? getEffectiveSwizSettings(swizSettings, sessionId ?? null, projectSettings)
    : null
  const activeSegments = activeSegmentsFromEffective(effective)
  const needs = computeSegmentNeeds(activeSegments)
  if (!ciProviders.has("github-actions")) needs.ci = false
  if (effective?.ci === false) needs.ci = false
  const gh = await fetchGhData(cwd, gitResult.branch, needs)
  const taskCounts =
    sessionTasks && sessionTasks.length > 0 ? buildTaskCountsFromTasks(sessionTasks) : null
  return {
    ...assembleSnapshot({
      shortCwd,
      gitResult,
      activeSegments,
      gh,
      effective,
      taskCounts,
      activeSkills: sessionStatus.activeSkills,
      execStats,
      queuedSteers,
    }),
    sessionPath: sessionStatus.sessionPath,
    infractionWantedLevel: sessionStatus.infractionWantedLevel,
    readsPerMinute: sessionStatus.readsPerMinute,
    fileOwnership,
  }
}

async function readWarmSnapshotFromDaemon(
  cwd: string,
  sessionId: string | null | undefined
): Promise<WarmStatusLineSnapshot | null> {
  const payload = await readDaemonJson<{ snapshot?: WarmStatusLineSnapshot }>(
    "/status-line/snapshot",
    {
      method: "POST",
      body: { cwd, sessionId },
    }
  )
  return payload?.snapshot ?? null
}

/**
 * Session tasks unioned with the project-keyed store for this cwd.
 *
 * The MCP task tools key the store by `projectKeyFromCwd(cwd)` while the native tools key it by
 * session id, so a session driven through MCP writes tasks the status line would otherwise never
 * see — rendering no task segment and a clean wanted level against a queue full of open work.
 */
async function readStatusLineSessionTasks(sessionId: string, cwd: string) {
  const { tasksDir } = findTaskStoreForSession(sessionId)
  try {
    return await readTasksAcrossStores(sessionId, projectKeyFromCwd(cwd), tasksDir)
  } catch (error) {
    // `null`, never `[]`: an unreadable store is not an empty queue. Collapsing
    // the two made a failed read indistinguishable from a session with no
    // tasks, so the segment silently fell through to whatever the daemon had
    // cached instead of reporting that this process could not read the store.
    debugLog(
      `status-line: task store unreadable: ${error instanceof Error ? error.message : error}`
    )
    return null
  }
}

async function readDaemonJson<T>(
  path: string,
  init?: {
    method?: "GET" | "POST"
    body?: unknown
  }
): Promise<T | null> {
  const timeout = Number(process.env.SWIZ_STATUS_DAEMON_TIMEOUT_MS ?? "400")
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const res = await fetch(`${DAEMON_ORIGIN}${path}`, {
      method: init?.method ?? "GET",
      headers: init?.body ? { "content-type": "application/json" } : undefined,
      body: init?.body ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    })
    if (!res.ok) return null
    return (await res.json().catch(() => null)) as T | null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function parseDaemonMetrics(
  payload: SerializedDaemonMetrics | null | undefined
): StatusLineDaemonMetrics | null {
  if (!payload) return null
  if (typeof payload.uptimeHuman !== "string") return null
  if (typeof payload.totalDispatches !== "number") return null
  return {
    uptimeHuman: payload.uptimeHuman,
    totalDispatches: payload.totalDispatches,
  }
}

async function readProjectMetricsFromDaemon(cwd: string): Promise<StatusLineDaemonMetrics | null> {
  const payload = await readDaemonJson<SerializedDaemonMetrics>(
    `/metrics?project=${encodeURIComponent(cwd)}`
  )
  return parseDaemonMetrics(payload)
}

function buildContextSegment(
  ctxPct: number,
  ctxTokens: number,
  ctxStats: ContextStats | null
): string {
  const ctxBar = progressBar(ctxPct, 20, ctxStats)
  const ctxColor = colorForPct(ctxPct)
  const tokenStr = ctxTokens > 0 ? ` ${DIM}${formatTokens(ctxTokens)}${R}` : ""
  const rangeSpread = ctxStats ? ctxStats.maxPct - ctxStats.minPct : 0
  const rangeWarn = rangeSpread > 0 && rangeSpread < 40 ? "⚠️ " : ""
  const rangeSeg =
    ctxStats && ctxStats.minPct !== ctxStats.maxPct
      ? ` ${DIM}${rangeWarn}(${ctxStats.minPct.toFixed(0)}–${ctxStats.maxPct.toFixed(0)}%)${R}`
      : ""
  return `${ctxBar}${ctxColor}${ctxPct.toFixed(0)}%${R}${tokenStr}${rangeSeg}`
}

const LIVENESS_EMOJI: Record<FetchStatus, string> = {
  ok: "💚",
  stale: "🟡",
  error: "🔴",
}

function buildBacklogSegment(snapshot: WarmStatusLineSnapshot): string {
  const liveness = LIVENESS_EMOJI[snapshot.fetchStatus] ?? ""
  if (snapshot.fetchStatus === "error") return `${liveness} ${DIM}no data${R}`
  const staleMark = snapshot.fetchStatus === "stale" ? ` ${DIM}(stale)${R}` : ""
  const syncStaleMark = snapshot.issueSyncStale ? ` \x1b[93m⚠ sync${R}` : ""
  const issueSeg =
    snapshot.issueCount !== null
      ? formatCountSegment(snapshot.issueCount, "issue", "issues", 10, 25)
      : ""
  const prSeg =
    snapshot.prCount !== null ? formatCountSegment(snapshot.prCount, "PR", "PRs", 5, 12) : ""
  const counts =
    snapshot.issueCount !== null || snapshot.prCount !== null
      ? [issueSeg, prSeg].filter(Boolean).join("  ")
      : ""
  return counts
    ? `${liveness} ${counts}${staleMark}${syncStaleMark}`
    : `${liveness}${syncStaleMark}`
}

function buildReviewSegment(snapshot: WarmStatusLineSnapshot): string {
  if (snapshot.reviewDecision === "CHANGES_REQUESTED") return `\x1b[91m⚠ changes requested${R}`
  if (snapshot.reviewDecision === "APPROVED") return `\x1b[92m✓ approved${R}`
  if (snapshot.commentCount > 0) return `${DIM}💬 ${snapshot.commentCount}${R}`
  return ""
}

export interface TaskCounts {
  total: number
  incomplete: number
  pending: number
  inProgress: number
}

export function buildTaskCountsFromTasks(tasks: ReadonlyArray<{ status: string }>): TaskCounts {
  let pending = 0
  let inProgress = 0
  let incomplete = 0
  for (const t of tasks) {
    if (t.status === "pending") {
      pending++
      incomplete++
    } else if (t.status === "in_progress") {
      inProgress++
      incomplete++
    } else if (isIncompleteTaskStatus(t.status)) {
      incomplete++
    }
  }
  return { total: tasks.length, incomplete, pending, inProgress }
}

function isTaskGovernanceHealthy(counts: TaskCounts): boolean {
  return counts.inProgress >= 1 && counts.pending >= 1 && counts.incomplete >= 2
}

/** Max glyphs rendered in any single task-tick group before collapsing into an overflow indicator. */
const MAX_TASK_TICKS = 10
/** @deprecated Use MAX_TASK_TICKS. */
export const MAX_DONE_TICKS = MAX_TASK_TICKS

function renderCappedTicks(count: number, glyph: string, color: string): string {
  if (count <= 0) return ""
  if (count <= MAX_TASK_TICKS) return `${color}${glyph.repeat(count)}${R}`
  const overflow = count - MAX_TASK_TICKS
  return `${color}${glyph.repeat(MAX_TASK_TICKS)}${R}${DIM}⋯${R}${color}+${overflow}${R}`
}

/**
 * GTA-style wanted level (0–3) rendered as red stars. Complements the compliance
 * emoji: 0 shows nothing, 1–3 show ★ per level so a "hot" session reads at a glance.
 */
export function renderWantedStars(wantedLevel: number | null | undefined): string {
  const level = typeof wantedLevel === "number" ? Math.min(Math.max(wantedLevel, 0), 3) : 0
  const stars = "★".repeat(level) + "☆".repeat(3 - level)
  // GTA-style meter: always visible. Dim empty stars when clear; bold red siren when raised.
  if (level <= 0) return `${DIM}☆☆☆${R}`
  return `${BOLD}\x1b[91m🚨 ${stars}${R}`
}

function taskGovernanceIndicator(counts: TaskCounts, durationSeconds?: number | null): string {
  if (!isTaskGovernanceHealthy(counts)) return "⚠️"
  return typeof durationSeconds === "number" && durationSeconds >= 120 ? "👏" : "👍"
}

export function formatTaskCountSegment(
  counts: TaskCounts | null | undefined,
  durationLabel?: string | null,
  durationSeconds?: number | null
): string {
  if (!counts || counts.total === 0) return ""
  const parts: string[] = []
  const done = counts.total - counts.incomplete
  const doneSeg = renderCappedTicks(done, "✔", "\x1b[92m")
  if (doneSeg) parts.push(doneSeg)
  const inProgressSeg = renderCappedTicks(counts.inProgress, "◼", "\x1b[93m")
  if (inProgressSeg) parts.push(inProgressSeg)
  const pendingSeg = renderCappedTicks(counts.pending, "◻", "\x1b[96m")
  if (pendingSeg) parts.push(pendingSeg)
  if (counts.incomplete > 0) {
    const indicator = taskGovernanceIndicator(counts, durationSeconds)
    parts.push(durationLabel ? `${indicator} ${DIM}${durationLabel}${R}` : indicator)
  }
  return parts.join(" ")
}

function formatExecStat(label: string, stat: ExecutionStatsSummary | null): string {
  if (stat?.typicalMs == null) return ""
  const color = stat.assessment === "negligible" ? "\x1b[92m" : "\x1b[91m"
  const seconds = stat.typicalMs / 1000
  const typical = seconds >= 10 ? seconds.toFixed(0) : seconds.toFixed(1)
  return `${DIM}${label}${R} ${color}${typical}s${R}${DIM}×${stat.sampleCount}${R}`
}

/** Typical (median) recent check runtimes and their run counts, e.g. `⏱ test 1.2s×12 lint 0.8s×4 typecheck 2.0s×3`. */
export function formatExecStatsSegment(stats: ProjectExecutionStats | null | undefined): string {
  if (!stats) return ""
  const parts = [
    formatExecStat("test", stats.test),
    formatExecStat("lint", stats.lint),
    formatExecStat("typecheck", stats.typecheck),
  ].filter(Boolean)
  if (parts.length === 0) return ""
  return `⏱ ${parts.join(" ")}`
}

function buildDaemonMetricsSegment(metrics: StatusLineDaemonMetrics | null | undefined): string {
  if (!metrics || metrics.totalDispatches <= 0) return ""
  const dispatchLabel = metrics.totalDispatches === 1 ? "dispatch" : "dispatches"
  return `${DIM}${metrics.uptimeHuman}${R} ${fg256(51)}${metrics.totalDispatches}${R} ${DIM}${dispatchLabel}${R}`
}

type SegChecker = (name: string) => boolean

function labeledSegment(enabled: boolean, label: string, value: string | null | undefined): string {
  return enabled && value ? `${DIM}${label}${R} ${value}` : ""
}

function buildLine1(
  seg: SegChecker,
  snapshot: WarmStatusLineSnapshot,
  a2: string,
  wantedLevel?: number | null
): string {
  const lbl = (s: string) => `${DIM}${s}${R}`
  const ciSeg = snapshot.ignoreCi ? "" : formatGitHubCiSegment(snapshot.ciState, snapshot.ciLabel)
  const reviewStatus = buildReviewSegment(snapshot)
  const wantedSeg = renderWantedStars(wantedLevel)
  return joinGroups([
    seg("repo") ? `${lbl("repo")} ${a2}${snapshot.shortCwd}${R}` : "",
    seg("git") && snapshot.gitInfo ? `${lbl("git")} ${snapshot.gitInfo}` : "",
    seg("git") && ciSeg ? `${lbl("ci")} ${ciSeg}` : "",
    seg("pr") && reviewStatus ? `${lbl("pr")} ${reviewStatus}` : "",
    // GTA-style: wanted level lives top-right, where there's the most room. Not
    // gated by statusLineSegments — it's a core safety indicator, always shown.
    wantedSeg ? `${lbl("wanted")} ${wantedSeg}` : "",
  ])
}

function buildModeSeg(
  a4: string,
  agentName: string | undefined,
  vimMode: string | undefined
): string {
  const agentTag = agentName ? `${a4}[${agentName}]${R}` : ""
  const vimTag = vimMode ? formatVimMode(vimMode) : ""
  return [agentTag, vimTag].filter(Boolean).join(" ")
}

/** Max distinct plugins or skills printed inline before collapsing into an overflow indicator. */
const MAX_ACTIVE_NAMES = 6

function renderCappedNames(names: string[], color: string, activeCount = names.length): string {
  const shown = names
    .slice(0, MAX_ACTIVE_NAMES)
    .map((name, index) => `${index < activeCount ? color : DIM}${name}${R}`)
  const overflow = names.length - shown.length
  if (overflow > 0) shown.push(`${DIM}⋯${R}${color}+${overflow}${R}`)
  return shown.join(" ")
}

/** Plugins that bundle the active skills, so the skill labels themselves can stay short. */
export function formatActivePluginsSegment(skills: string[] | null | undefined): string {
  return renderCappedNames(pluginNamesFromSkills(skills ?? []), "\x1b[94m")
}

/** Newest first. Skills too old to satisfy a gate are dimmed: they need reading again. */
export function formatActiveSkillsSegment(skills: string[] | null | undefined): string {
  const labels = compactSkillLabels(skills ?? [])
  const baseNames = labels.map((label) => label.split(":").pop()!)
  const active = new Set([...new Set(baseNames)].slice(0, SKILL_WINDOW_MAX_SKILLS))
  const firstInactive = baseNames.findIndex((name) => !active.has(name))
  return renderCappedNames(
    labels.map((skill) => `/${skill}`),
    "\x1b[95m",
    firstInactive === -1 ? labels.length : firstInactive
  )
}

function buildLine3(options: {
  seg: SegChecker
  snapshot: WarmStatusLineSnapshot
  daemonMetrics: StatusLineDaemonMetrics | null | undefined
  a4: string
  agentName: string | undefined
  vimMode: string | undefined
  taskCounts: TaskCounts | null | undefined
  activeSkills: string[] | null | undefined
}): string {
  const { seg, snapshot, daemonMetrics, a4, agentName, vimMode, taskCounts, activeSkills } = options
  const stateSeg = formatProjectState(snapshot.projectState)
  const ghCountSeg = buildBacklogSegment(snapshot)
  const daemonMetricsSeg = buildDaemonMetricsSegment(daemonMetrics)
  const taskSeg = formatTaskCountSegment(
    taskCounts,
    snapshot.complianceDurationLabel,
    snapshot.complianceDurationSeconds
  )
  const pluginsSeg = formatActivePluginsSegment(activeSkills)
  const skillsSeg = formatActiveSkillsSegment(activeSkills)
  const steersSeg = formatQueuedSteersSegment(snapshot.queuedSteers)
  const checksSeg = formatExecStatsSegment(snapshot.execStats)
  const readsSeg = formatReadRateSegment(snapshot.readsPerMinute)
  const ownersSeg = formatFileOwnershipSegment(snapshot.fileOwnership)
  const modeSeg = buildModeSeg(a4, agentName, vimMode)
  const flagsStr = snapshot.settingsParts.join(" ")
  return joinGroups([
    labeledSegment(seg("state"), "state", stateSeg),
    labeledSegment(seg("tasks"), "tasks", taskSeg),
    labeledSegment(seg("plugins"), "plugins", pluginsSeg),
    labeledSegment(seg("skills"), "skills", skillsSeg),
    labeledSegment(seg("steers"), "steers", steersSeg),
    labeledSegment(seg("backlog"), "backlog", ghCountSeg),
    labeledSegment(seg("checks"), "checks", checksSeg),
    labeledSegment(seg("reads"), "reads", readsSeg),
    labeledSegment(seg("owners"), "owners", ownersSeg),
    labeledSegment(seg("metrics"), "metrics", daemonMetricsSeg),
    labeledSegment(seg("mode"), "mode", modeSeg),
    labeledSegment(seg("flags"), "flags", flagsStr),
    labeledSegment(seg("time"), "time", `${DIM}${formatTime()}${R}`),
  ])
}

function buildLine2(opts: {
  seg: SegChecker
  ctxPct: number
  ctxTokens: number
  ctxStats: ContextStats | null
  model: string
  rb: (s: string, idx?: number) => string
}): string {
  const { seg, ctxPct, ctxTokens, ctxStats, model, rb } = opts
  const lbl = (s: string) => `${DIM}${s}${R}`
  const ctxSeg = buildContextSegment(ctxPct, ctxTokens, ctxStats)
  return joinGroups([
    seg("model") ? `${lbl("model")} ${rb(model)}` : "",
    seg("ctx") && ctxPct > 0 ? `${lbl("ctx")} ${ctxSeg}` : "",
  ])
}

interface StatusLineRenderOptions {
  input: StatusLineInput
  snapshot: WarmStatusLineSnapshot
  daemonMetrics?: StatusLineDaemonMetrics | null
  taskCounts?: TaskCounts | null
  activeSkills?: string[] | null
  wantedLevel?: number | null
  ctxPct: number
  ctxTokens: number
  ctxStats: ContextStats | null
  timeOffset: number
}

function createSegmentChecker(activeSegments: string[]): SegChecker {
  if (activeSegments.length === 0) return () => true
  const activeSegmentSet = new Set(activeSegments)
  return (name) => activeSegmentSet.has(name)
}

function selectedTaskCounts(opts: StatusLineRenderOptions): TaskCounts | null {
  return opts.taskCounts ?? opts.snapshot.taskCounts ?? null
}

function selectedActiveSkills(opts: StatusLineRenderOptions): string[] | null {
  return opts.activeSkills ?? opts.snapshot.activeSkills ?? null
}

function selectedWantedLevel(opts: StatusLineRenderOptions): number {
  const explicitWantedLevel = opts.wantedLevel ?? 0
  return explicitWantedLevel || (opts.snapshot.wantedLevel ?? 0)
}

export function renderStatusLineFromSnapshot(opts: StatusLineRenderOptions): string {
  const { input, snapshot, ctxPct, ctxTokens, ctxStats, timeOffset } = opts
  const daemonMetrics = opts.daemonMetrics ?? null
  const taskCounts = selectedTaskCounts(opts)
  const activeSkills = selectedActiveSkills(opts)
  const seg = createSegmentChecker(snapshot.activeSegments)

  const a2 = fg256(RAINBOW[(timeOffset + 6) % RL]!)
  const a4 = fg256(RAINBOW[(timeOffset + 18) % RL]!)
  const rb = (s: string, idx = 0) => rainbowStr(s, idx, timeOffset)
  const model = input.model?.display_name ?? "claude"

  const line1 = buildLine1(seg, snapshot, a2, selectedWantedLevel(opts))
  const line2 = buildLine2({ seg, ctxPct, ctxTokens, ctxStats, model, rb })
  const line3 = buildLine3({
    seg,
    snapshot,
    daemonMetrics,
    a4,
    agentName: input.agent?.name,
    vimMode: input.vim?.mode,
    taskCounts,
    activeSkills,
  })

  const fill = `${DIM}─${R}`
  return [
    `${rb("┌──")} ${line1 || fill}`,
    `${rb("├──")} ${line2 || fill}`,
    `${rb("└──")} ${line3 || fill}`,
  ].join("\n")
}

async function resolveStatusSessionPath(
  cwd: string,
  sessionId: string | null
): Promise<string | null> {
  try {
    const sessions = await findAllProviderSessions(cwd)
    const session = sessionId
      ? sessions.find((candidate) => candidate.id === sessionId)
      : sessions[0]
    return session?.path ?? null
  } catch {
    return null
  }
}

async function applySnapshotFallbacks(
  snapshot: WarmStatusLineSnapshot,
  cwd: string,
  sessionId: string | null,
  sessionPath: string | null
): Promise<string[] | null | undefined> {
  let activeSkills = snapshot.activeSkills
  if (activeSkills == null && sessionPath) {
    activeSkills = await readRecentTranscriptLines(sessionPath)
      .then(displayedSkills)
      .catch(() => null)
  }
  if (snapshot.execStats === undefined) snapshot.execStats = await readExecStatsForCwd(cwd)
  if (snapshot.queuedSteers === undefined) {
    snapshot.queuedSteers = await readQueuedSteerCounts(sessionId)
  }
  if (snapshot.readsPerMinute === undefined && sessionPath) {
    snapshot.readsPerMinute = await readRecentTranscriptLines(sessionPath)
      .then((lines) => computeReadsPerMinute(lines, Date.now(), cwd))
      .catch(() => null)
  }
  if (snapshot.fileOwnership === undefined) {
    snapshot.fileOwnership = await resolveProjectFileOwnershipSummary(cwd)
  }
  return activeSkills
}

export async function computeWantedLevel(
  snapshot: WarmStatusLineSnapshot,
  taskCounts: TaskCounts | null,
  sessionPath: string | null,
  readLines: typeof readSessionLines = readSessionLines
): Promise<number> {
  let wantedLevel = Math.max(snapshot.wantedLevel ?? 0, complianceBaselineWantedLevel(taskCounts))
  if (snapshot.infractionWantedLevel !== undefined) {
    return Math.max(wantedLevel, snapshot.infractionWantedLevel ?? 0)
  }
  if (!sessionPath) return wantedLevel
  try {
    const lines = await readLines(sessionPath)
    wantedLevel = Math.max(wantedLevel, standingWantedLevel(lines).wantedLevel)
  } catch {
    // Leave the compliance-derived baseline in place
  }
  return wantedLevel
}

function statusLineInputContext(input: StatusLineInput): {
  cwd: string
  ctxPct: number
  ctxTokens: number
  sessionId: string | null
} {
  return {
    cwd: input.workspace?.current_dir ?? process.cwd(),
    ctxPct: input.context_window?.used_percentage ?? 0,
    ctxTokens: input.context_window?.current_usage ?? 0,
    sessionId: input.session_id ?? null,
  }
}

function resolveStatusTaskCounts(
  snapshot: WarmStatusLineSnapshot,
  sessionTasks: ReadonlyArray<{ status: string }> | null
): TaskCounts | null {
  // The locally read queue is this process's own fresh view. The snapshot may
  // come from a long-lived daemon whose per-process caches predate recent
  // writes, so the two can disagree — and preferring the snapshot let a 400ms
  // network race decide which of the two rendered, making the segment flicker
  // between them on consecutive redraws. A null local read means the read
  // failed, which is the only case where the snapshot is the better answer.
  if (sessionTasks && sessionTasks.length > 0) return buildTaskCountsFromTasks(sessionTasks)
  return snapshot.taskCounts ?? null
}

async function runStatusLine(input: StatusLineInput): Promise<void> {
  const { cwd, ctxPct, ctxTokens, sessionId } = statusLineInputContext(input)
  const timeOffset = Math.floor(Date.now() / 1667) % RL
  const [ctxStats, warmSnapshot, daemonMetrics, renderSettings, sessionTasks] = await Promise.all([
    updateContextStats(cwd, ctxPct),
    readWarmSnapshotFromDaemon(cwd, sessionId),
    readProjectMetricsFromDaemon(cwd),
    resolveStatusLineRenderSettings(cwd, sessionId),
    sessionId ? readStatusLineSessionTasks(sessionId, cwd) : Promise.resolve([]),
  ])
  const snapshot = applyRenderSettingsToSnapshot(
    warmSnapshot ?? (await computeWarmStatusLineSnapshot(cwd, sessionId)),
    renderSettings
  )
  const taskCounts = resolveStatusTaskCounts(snapshot, sessionTasks)
  const sessionPath =
    snapshot.sessionPath === undefined
      ? await resolveStatusSessionPath(cwd, sessionId)
      : snapshot.sessionPath
  const activeSkills = await applySnapshotFallbacks(snapshot, cwd, sessionId, sessionPath)
  const wantedLevel = await computeWantedLevel(snapshot, taskCounts, sessionPath)
  console.log(
    renderStatusLineFromSnapshot({
      input,
      snapshot,
      daemonMetrics,
      taskCounts,
      activeSkills,
      wantedLevel,
      ctxPct,
      ctxTokens,
      ctxStats,
      timeOffset,
    })
  )
}

export const statusLineCommand: Command = {
  name: "status-line",
  description: "Output a rich ANSI status bar for Claude Code's statusLine hook",
  usage: "swiz status-line  # reads JSON from stdin",
  async run() {
    const input: StatusLineInput = await Bun.stdin.json().catch(() => ({}))
    await runStatusLine(input)
  },
}
