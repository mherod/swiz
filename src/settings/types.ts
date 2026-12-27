import { z } from "zod"
import type { HookGroup } from "../hook-group-types.ts"

// ─── Central Zod enums — single source of truth for all domain types ─────────

export const policyProfileSchema = z.enum(["solo", "team", "strict"])
export type PolicyProfile = z.infer<typeof policyProfileSchema>

export const ambitionModeSchema = z.enum(["standard", "aggressive", "creative", "reflective"])
export type AmbitionMode = z.infer<typeof ambitionModeSchema>

export const collaborationModeSchema = z.enum(["auto", "solo", "team", "relaxed-collab"])
export type CollaborationMode = z.infer<typeof collaborationModeSchema>

export const auditStrictnessSchema = z.enum(["strict", "relaxed", "local-dev"])
export type AuditStrictness = z.infer<typeof auditStrictnessSchema>

export const projectStateSchema = z.enum([
  "planning",
  "developing",
  "reviewing",
  "addressing-feedback",
])
export type ProjectState = z.infer<typeof projectStateSchema>

/** Collaboration modes as an array — derived from the schema. */
export const COLLABORATION_MODES: CollaborationMode[] = collaborationModeSchema.options

/** Valid transitions from each project state. All states are active work phases. */
export const STATE_TRANSITIONS: Record<ProjectState, ProjectState[]> = {
  planning: ["developing"],
  developing: ["reviewing", "planning"],
  reviewing: ["addressing-feedback", "developing"],
  "addressing-feedback": ["reviewing", "developing"],
}

/** All valid project states — derived from the schema. */
export const PROJECT_STATES: ProjectState[] = projectStateSchema.options

/** No terminal states — every state is an active work phase. */
export const TERMINAL_STATES: ProjectState[] = []

// ─── State transition schemas ─────────────────────────────────────────────────

export const stateHistoryEntrySchema = z.object({
  from: projectStateSchema.nullable(),
  to: projectStateSchema,
  timestamp: z.string().min(1),
  sessionId: z.string().trim().min(1).optional().catch(undefined),
})
export type StateHistoryEntry = z.infer<typeof stateHistoryEntrySchema>

export const stateDataSchema = z.object({
  state: projectStateSchema,
  stateHistory: z.array(stateHistoryEntrySchema).catch([]),
})
export type StateData = z.infer<typeof stateDataSchema>

// ─── Settings schemas ─────────────────────────────────────────────────────────

export interface SessionSwizSettings {
  autoContinue?: boolean
  prMergeMode?: boolean
  ambitionMode?: AmbitionMode
  collaborationMode?: CollaborationMode
  autoSteerTranscriptWatching?: boolean
  speak?: boolean
}

export type SettingsScope = "global" | "project" | "session"
export type SettingValueKind = "boolean" | "numeric" | "string"

export interface SettingDoc {
  /** Human-readable description of what this setting does, shown in `swiz settings show`. */
  description?: string
  /** Explanation of the concrete effect when this setting is changed — shown after enable/disable/set. */
  effectExplanation?: string
  valuePlaceholder?: string
  enableDescription?: string
  disableDescription?: string
  setDescription?: string
}

export interface SettingDef {
  key: string
  aliases: string[]
  kind: SettingValueKind
  scopes: readonly SettingsScope[]
  /** Default value used in DEFAULT_SETTINGS and schema .catch() fallback. */
  default?: boolean | number | string
  /** Custom Zod schema for this field (e.g. z.enum for constrained strings). When omitted, derived from kind. */
  zodSchema?: import("zod").ZodTypeAny
  docs?: SettingDoc
  validate?: (value: string) => string | null
}

/** Project-local policy config — lives in <repo>/.swiz/config.json */
export interface ProjectSwizSettings {
  /** Per-project auto-continue override. */
  autoContinue?: boolean
  /** Input idle minutes before delivery-only stop checks apply; 0 disables. */
  idleDeliveryMinutes?: number
  profile?: PolicyProfile
  trivialMaxFiles?: number
  trivialMaxLines?: number
  /** Project default branch override (e.g. "main", "master", "trunk"). */
  defaultBranch?: string
  memoryLineThreshold?: number
  divergenceAdvisoryThreshold?: number
  divergenceSteerThreshold?: number
  memoryWordThreshold?: number
  largeFileSizeKb?: number
  dirtyWorktreeThreshold?: number
  ambitionMode?: AmbitionMode
  /** Per-project collaboration mode override (e.g. team repos require PR flow). */
  collaborationMode?: CollaborationMode
  /** Run lint and typecheck quality checks before allowing session stop. */
  qualityChecksGate?: boolean
  /** Enable GitHub Actions CI awareness and checks. */
  ci?: boolean
  /** Block git push unless the user has explicitly approved it. */
  pushGate?: boolean
  /** Enable Swiz's Git sandbox retry checks and guidance. */
  gitSandboxEnforcement?: boolean
  /** Read agent output aloud using text-to-speech. */
  speak?: boolean
  /** Emit a WebSearch reminder in the session context at session start. Defaults to true. */
  suggestWebSearch?: boolean
  /** Enable daemon-driven auto-steering by monitoring session transcripts. */
  autoSteerTranscriptWatching?: boolean
  /**
   * Max concurrent executeDispatch runs from transcript monitoring for this project; unset inherits global.
   * Only positive values are stored in project config (see persistence normalization).
   */
  transcriptMonitorMaxConcurrentDispatches?: number
  /** Enforce feature-branch workflow even for solo repositories. */
  strictNoDirectMain?: boolean
  /** When true, work directly on the default branch — no feature branches or PRs. */
  trunkMode?: boolean
  /** Allow agents to create linked Git worktrees, subject to the project's branch policy. */
  allowWorktrees?: boolean
  /** Allow the daemon to fast-forward this checkout after a successful background fetch. */
  autoPull?: boolean
  /** Control governance strictness: strict (always enforce), relaxed (relax for exploratory), local-dev (relax locally, strict for push/CI). */
  auditStrictness?: AuditStrictness
  /** Warn when an in-progress task exceeds this runtime. */
  taskDurationWarningMinutes?: number
  /** Override skill recency gate: max session turns to look back (default 30). */
  skillRecencyMaxTurns?: number
  /** Override skill recency gate: max age in minutes to look back (default 20). */
  skillRecencyMaxAgeMinutes?: number
  /** Hook filenames to skip for this project (e.g. "stop-ship-checklist.ts") */
  disabledHooks?: string[]
  /** External hook plugin bundles — package names or local paths */
  plugins?: string[]
  /** Project-local hook groups — merged after built-in and plugin hooks */
  hooks?: HookGroup[]
  /** Glob patterns for files exempt from large-file checks (e.g. "test-fixtures/**") */
  largeFileAllowPatterns?: string[]
  /** When true, mergeActionPlanIntoTasks() auto-creates tasks from action plan steps in stop/governance hooks. */
  actionPlanMerge?: boolean
}

/** Resolved policy thresholds after merging global + project config */
export interface ResolvedPolicy {
  trivialMaxFiles: number
  trivialMaxLines: number
  profile: PolicyProfile | null
  source: "project" | "default"
}

/** All available status-line segment names. */
export const ALL_STATUS_LINE_SEGMENTS = [
  "repo",
  "git",
  "pr",
  "model",
  "ctx",
  "state",
  "tasks",
  "plugins",
  "skills",
  "backlog",
  "checks",
  "reads",
  "owners",
  "metrics",
  "mode",
  "flags",
  "time",
] as const

export type StatusLineSegment = (typeof ALL_STATUS_LINE_SEGMENTS)[number]

export interface SwizSettings {
  autoContinue: boolean
  /** macOS input idle threshold for delivery-only stop checks; 0 disables. */
  idleDeliveryMinutes: number
  critiquesEnabled: boolean
  ambitionMode: AmbitionMode
  collaborationMode: CollaborationMode
  narratorVoice: string
  narratorSpeed: number
  prAgeGateMinutes: number
  prMergeMode: boolean
  pushCooldownMinutes: number
  pushGate: boolean
  sandboxedEdits: boolean
  /** Enable Swiz's Git sandbox retry checks and guidance; host permissions remain independent. */
  gitSandboxEnforcement: boolean
  speak: boolean
  /** When true, emit a WebSearch reminder context block at session start. */
  suggestWebSearch: boolean
  /** When true, types "Continue" into the terminal after every tool call via AppleScript. */
  autoSteer: boolean
  /** When true, rewrite scheduled steer messages into a natural paragraph via OpenRouter before delivery. */
  humaniseAutoSteer: boolean
  /** Rewrite all delivered hook context independently of scheduled auto-steer messages. */
  humaniseHookContext: boolean
  /** When true, allow transcript/session monitoring to synthesize pseudo-hook dispatches. */
  swizNotifyHooks: boolean
  /** When true, the daemon monitors session transcripts and triggers auto-steer via post-tool hooks. */
  autoSteerTranscriptWatching: boolean
  /**
   * Max concurrent transcript-monitor executeDispatch calls (0 = unlimited, same as legacy behavior).
   */
  transcriptMonitorMaxConcurrentDispatches: number
  updateMemoryFooter: boolean
  gitStatusGate: boolean
  nonDefaultBranchGate: boolean
  /** Enable GitHub Actions CI awareness and checks. */
  ci: boolean
  changesRequestedGate: boolean
  personalRepoIssuesGate: boolean
  /** When true, blocks issue close commands unless explicitly allowed. */
  issueCloseGate: boolean
  /** When true, prompt to update memory files when session stops. */
  memoryUpdateReminder: boolean
  /** When true, runs lint and typecheck quality checks before allowing session stop. */
  qualityChecksGate: boolean
  /** When true, skips the secret/credential pattern scan in the push-checks-gate hook. */
  skipSecretScan: boolean
  /** When true, blocks all direct pushes to the default branch regardless of repo type. */
  strictNoDirectMain: boolean
  /** When true, work directly on the default branch — no feature branches or PRs. */
  trunkMode: boolean
  /** New worktrees require an explicit project opt-in. */
  allowWorktrees: boolean
  /** Only a project can opt in to automatic fast-forwards. */
  autoPull: boolean
  /** When true, project state auto-transitions based on git/PR lifecycle events (e.g. developing→reviewing on PR create). Task-status completion is governed separately by taskAutoTransition. */
  autoTransition: boolean
  /** When true, completing a still-pending task auto-transitions it through in_progress in one step (always gated on completion evidence). When false, each status change must be explicit. */
  taskAutoTransition: boolean
  /** Control governance strictness: strict (always enforce), relaxed (relax for exploratory), local-dev (relax locally, strict for push/CI). */
  auditStrictness: AuditStrictness
  taskDurationWarningMinutes: number
  skillRecencyMaxTurns: number
  skillRecencyMaxAgeMinutes: number
  memoryLineThreshold: number
  divergenceAdvisoryThreshold: number
  divergenceSteerThreshold: number
  memoryWordThreshold: number
  largeFileSizeKb: number
  /** Hard-block threshold for the push-gate large-file check (KB). Default 5120 (5MB). */
  largeFileSizeBlockKb: number
  /** Dirty-file count threshold for the worktree gate hook. */
  dirtyWorktreeThreshold: number
  /** When true, mergeActionPlanIntoTasks() auto-creates tasks from action plan steps in stop/governance hooks. */
  actionPlanMerge: boolean
  /** When true, the stop hook suggests /end-of-day when unpushed commits exist. */
  enforceEndOfDay: boolean
  /** When true, a PreToolUse hook emits advisory context for silent retry loops. */
  enforceUnblockMyself: boolean
  /** When true, the PostToolUse hook suggests /mid-session-checkin when drift signals fire (opt-in, experimental). */
  enforceMidSessionCheckin: boolean
  /** When true, the SessionStart hook suggests /morning-standup once per calendar day (opt-in). */
  enforceMorningStandup: boolean
  /** When true, the SessionStart hook suggests /weekly-retro on the first session of each ISO week (opt-in). */
  enforceWeeklyRetro: boolean
  /**
   * When true, dispatch short-circuits hook execution for MCP tools (tool_name starting with "mcp__"),
   * so PreToolUse/PostToolUse hooks never match against MCP tool invocations. Defaults to true.
   */
  ignoreMcpTools: boolean
  /**
   * When true, dispatch short-circuits hook execution for orchestrated Task subagent sessions
   * (Claude Code populates agent_type/agent_id on the hook payload). Defaults to true.
   * The push/commit safety floor (preCommit, commitMsg, prePush) is never relaxed.
   */
  relaxSubagentHooks: boolean
  /** When true, `swiz mcp` advertises Claude channel capabilities and runs channel delivery. Defaults to false. */
  mcpChannels: boolean
  /** Which segments to display in the status line. Defaults to all segments. */
  statusLineSegments: StatusLineSegment[]
  sessions: Record<string, SessionSwizSettings>
  /** Global hook filenames to skip (e.g. "stop-ship-checklist.ts") */
  disabledHooks?: string[]
  /**
   * Optional HMAC secret used to verify `X-Hub-Signature-256` on incoming GitHub webhook payloads
   * for the `POST /ci-watch/webhook` daemon endpoint. Leave unset to skip signature verification
   * (useful during local development when no public webhook URL is available).
   */
  githubWebhookSecret?: string
}

type EffectiveSettingsBase = Omit<SwizSettings, "sessions" | "disabledHooks">

export interface EffectiveSwizSettings extends EffectiveSettingsBase {
  source: "global" | "session"
}

/** Resolve effective memory thresholds with per-value source tracking. */
export interface ResolvedMemoryThresholds {
  memoryLineThreshold: number
  memoryLineSource: "project" | "user" | "default"
  memoryWordThreshold: number
  memoryWordSource: "project" | "user" | "default"
}

// ─── Zod schemas for settings objects ────────────────────────────────────────

export const sessionSwizSettingsSchema = z.object({
  autoContinue: z.boolean().optional(),
  prMergeMode: z.boolean().optional(),
  ambitionMode: ambitionModeSchema.optional(),
  collaborationMode: collaborationModeSchema.optional(),
  autoSteerTranscriptWatching: z.boolean().optional(),
  speak: z.boolean().optional(),
})

export function migrateCiSettings(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw
  const obj = { ...(raw as Record<string, unknown>) }
  if (typeof obj.ci !== "boolean") {
    if (typeof obj.ignoreCi === "boolean" || typeof obj.githubCiGate === "boolean") {
      obj.ci = obj.ignoreCi !== true && obj.githubCiGate !== false
    }
  }
  delete obj.ignoreCi
  delete obj.githubCiGate
  return obj
}

export const projectSettingsSchema = z.preprocess(
  migrateCiSettings,
  z.object({
    autoContinue: z.boolean().optional(),
    idleDeliveryMinutes: z.number().int().min(0).max(1440).optional(),
    profile: policyProfileSchema.optional(),
    trivialMaxFiles: z.number().int().min(1).optional(),
    trivialMaxLines: z.number().int().min(1).optional(),
    defaultBranch: z.string().min(1).regex(/^\S+$/).optional(),
    memoryLineThreshold: z.number().int().min(1).optional(),
    divergenceAdvisoryThreshold: z.number().int().min(1).optional(),
    divergenceSteerThreshold: z.number().int().min(1).optional(),
    memoryWordThreshold: z.number().int().min(1).optional(),
    largeFileSizeKb: z.number().int().min(1).optional(),
    dirtyWorktreeThreshold: z.number().int().min(1).optional(),
    ambitionMode: ambitionModeSchema.optional(),
    collaborationMode: collaborationModeSchema.optional(),
    speak: z.boolean().optional(),
    autoSteerTranscriptWatching: z.boolean().optional(),
    transcriptMonitorMaxConcurrentDispatches: z.number().int().min(0).max(64).optional(),
    pushGate: z.boolean().optional(),
    gitSandboxEnforcement: z.boolean().optional(),
    qualityChecksGate: z.boolean().optional(),
    ci: z.boolean().optional(),
    strictNoDirectMain: z.boolean().optional(),
    trunkMode: z.boolean().optional(),
    allowWorktrees: z.boolean().optional(),
    autoPull: z.boolean().optional(),
    auditStrictness: auditStrictnessSchema.optional(),
    taskDurationWarningMinutes: z.number().int().min(1).optional(),
    skillRecencyMaxTurns: z.number().int().min(1).optional(),
    skillRecencyMaxAgeMinutes: z.number().int().min(1).optional(),
    disabledHooks: z.array(z.string().min(1)).optional(),
    plugins: z.array(z.string().min(1)).optional(),
    largeFileAllowPatterns: z.array(z.string().min(1)).optional(),
    actionPlanMerge: z.boolean().optional(),
  })
)
