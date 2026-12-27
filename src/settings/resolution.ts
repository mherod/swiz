import { readProjectSettings, readSwizSettings } from "./persistence"
import type {
  EffectiveSwizSettings,
  PolicyProfile,
  ProjectSwizSettings,
  ResolvedMemoryThresholds,
  ResolvedPolicy,
  SwizSettings,
} from "./types"

type EffectiveSettingsBase = Omit<SwizSettings, "sessions" | "disabledHooks">

/** Numeric setting keys that exist on both global and project settings. */
type NumericSettingKey = {
  [K in keyof SwizSettings]: SwizSettings[K] extends number | undefined ? K : never
}[keyof SwizSettings] &
  keyof ProjectSwizSettings

/**
 * Resolve a numeric setting from disk using the standard 3-tier hierarchy:
 * project config > global config > default.
 *
 * Replaces the duplicated resolveWordLimit / resolveThreshold / resolveSizeLimitKb
 * pattern across hooks. Reads both settings files in parallel for performance.
 */
export async function resolveNumericSetting(
  cwd: string,
  key: NumericSettingKey,
  defaultValue: number
): Promise<number> {
  const [globalSettings, projectSettings] = await Promise.all([
    readSwizSettings(),
    readProjectSettings(cwd),
  ])
  return projectSettings?.[key] ?? globalSettings[key] ?? defaultValue
}

/** Default trivial-change thresholds (mirrors the gate hook's original hard-coded values) */
export const DEFAULT_MEMORY_LINE_THRESHOLD = 1400
export const DEFAULT_MEMORY_WORD_THRESHOLD = 5000
export const DEFAULT_LARGE_FILE_SIZE_KB = 500
export const DEFAULT_TASK_DURATION_WARNING_MINUTES = 10
export const DEFAULT_SKILL_RECENCY_MAX_TURNS = 100
export const DEFAULT_SKILL_RECENCY_MAX_AGE_MINUTES = 20

export const DEFAULT_DIRTY_WORKTREE_THRESHOLD = 15
export const DEFAULT_TRIVIAL_MAX_FILES = 3
export const DEFAULT_TRIVIAL_MAX_LINES = 20

/** Named policy profiles with preset thresholds */
export const POLICY_PROFILES: Record<
  PolicyProfile,
  { trivialMaxFiles: number; trivialMaxLines: number }
> = {
  solo: { trivialMaxFiles: 10, trivialMaxLines: 100 },
  team: { trivialMaxFiles: 3, trivialMaxLines: 20 },
  strict: { trivialMaxFiles: 1, trivialMaxLines: 10 },
}

/** Resolve effective policy thresholds from a project config (if any). */
export function resolvePolicy(project: ProjectSwizSettings | null): ResolvedPolicy {
  if (!project) {
    return {
      trivialMaxFiles: DEFAULT_TRIVIAL_MAX_FILES,
      trivialMaxLines: DEFAULT_TRIVIAL_MAX_LINES,
      profile: null,
      source: "default",
    }
  }

  let trivialMaxFiles = DEFAULT_TRIVIAL_MAX_FILES
  let trivialMaxLines = DEFAULT_TRIVIAL_MAX_LINES
  let resolvedProfile: PolicyProfile | null = null

  if (project.profile) {
    resolvedProfile = project.profile
    const preset = POLICY_PROFILES[project.profile]
    trivialMaxFiles = preset.trivialMaxFiles
    trivialMaxLines = preset.trivialMaxLines
  }

  // Per-field overrides take precedence over the named profile
  if (project.trivialMaxFiles !== undefined) trivialMaxFiles = project.trivialMaxFiles
  if (project.trivialMaxLines !== undefined) trivialMaxLines = project.trivialMaxLines

  return { trivialMaxFiles, trivialMaxLines, profile: resolvedProfile, source: "project" }
}

function resolveTieredValue(
  projectVal: number | undefined,
  userVal: number | undefined,
  defaultVal: number
): { value: number; source: "project" | "user" | "default" } {
  if (projectVal !== undefined) return { value: projectVal, source: "project" }
  if (userVal !== undefined) return { value: userVal, source: "user" }
  return { value: defaultVal, source: "default" }
}

/** Resolve effective memory thresholds with per-value source tracking. */
export function resolveMemoryThresholds(
  project: ProjectSwizSettings | null,
  user: { memoryLineThreshold?: number; memoryWordThreshold?: number },
  defaults: { memoryLineThreshold: number; memoryWordThreshold: number }
): ResolvedMemoryThresholds {
  const line = resolveTieredValue(
    project?.memoryLineThreshold,
    user.memoryLineThreshold,
    defaults.memoryLineThreshold
  )
  const word = resolveTieredValue(
    project?.memoryWordThreshold,
    user.memoryWordThreshold,
    defaults.memoryWordThreshold
  )
  return {
    memoryLineThreshold: line.value,
    memoryLineSource: line.source,
    memoryWordThreshold: word.value,
    memoryWordSource: word.source,
  }
}

/** Keys where project settings can override global settings. */
const PROJECT_OVERRIDABLE_KEYS = [
  "autoContinue",
  "idleDeliveryMinutes",
  "ambitionMode",
  "auditStrictness",
  "collaborationMode",
  "pushGate",
  "gitSandboxEnforcement",
  "qualityChecksGate",
  "strictNoDirectMain",
  "trunkMode",
  "taskDurationWarningMinutes",
  "skillRecencyMaxTurns",
  "skillRecencyMaxAgeMinutes",
  "largeFileSizeKb",
  "dirtyWorktreeThreshold",
  "divergenceAdvisoryThreshold",
  "divergenceSteerThreshold",
  "speak",
  "suggestWebSearch",
  "autoSteerTranscriptWatching",
  "transcriptMonitorMaxConcurrentDispatches",
  "actionPlanMerge",
  "ci",
] as const satisfies ReadonlyArray<keyof ProjectSwizSettings & keyof SwizSettings>

/** Resolve fields that support project-level overrides. */
function resolveProjectOverrides(
  settings: SwizSettings,
  projectSettings?: ProjectSwizSettings | null
): Pick<SwizSettings, (typeof PROJECT_OVERRIDABLE_KEYS)[number]> {
  const result = {} as Record<string, any>
  for (const key of PROJECT_OVERRIDABLE_KEYS) {
    result[key] = projectSettings?.[key] ?? settings[key]
  }
  return result as Pick<SwizSettings, (typeof PROJECT_OVERRIDABLE_KEYS)[number]>
}

function buildBaseSettings(
  settings: SwizSettings,
  projectSettings?: ProjectSwizSettings | null
): EffectiveSettingsBase {
  const overrides = resolveProjectOverrides(settings, projectSettings)
  return {
    // A value in a global settings file must never opt a project in.
    allowWorktrees: projectSettings?.allowWorktrees === true,
    autoPull: projectSettings?.autoPull === true,
    critiquesEnabled: settings.critiquesEnabled,
    narratorVoice: settings.narratorVoice,
    narratorSpeed: settings.narratorSpeed,
    prAgeGateMinutes: settings.prAgeGateMinutes,
    prMergeMode: settings.prMergeMode,
    pushCooldownMinutes: settings.pushCooldownMinutes,
    skipSecretScan: settings.skipSecretScan,
    sandboxedEdits: settings.sandboxedEdits,
    ignoreMcpTools: settings.ignoreMcpTools,
    relaxSubagentHooks: settings.relaxSubagentHooks,
    mcpChannels: settings.mcpChannels,
    autoSteer: settings.autoSteer,
    humaniseAutoSteer: settings.humaniseAutoSteer,
    humaniseHookContext: settings.humaniseHookContext,
    swizNotifyHooks: settings.swizNotifyHooks,
    updateMemoryFooter: settings.updateMemoryFooter,
    gitStatusGate: settings.gitStatusGate,
    nonDefaultBranchGate: settings.nonDefaultBranchGate,
    autoTransition: settings.autoTransition,
    taskAutoTransition: settings.taskAutoTransition,
    changesRequestedGate: settings.changesRequestedGate,
    personalRepoIssuesGate: settings.personalRepoIssuesGate,
    issueCloseGate: settings.issueCloseGate,
    memoryUpdateReminder: settings.memoryUpdateReminder,
    memoryLineThreshold: settings.memoryLineThreshold,
    memoryWordThreshold: settings.memoryWordThreshold,
    largeFileSizeBlockKb: settings.largeFileSizeBlockKb,
    statusLineSegments: settings.statusLineSegments,
    enforceEndOfDay: settings.enforceEndOfDay,
    enforceUnblockMyself: settings.enforceUnblockMyself,
    enforceMidSessionCheckin: settings.enforceMidSessionCheckin,
    enforceMorningStandup: settings.enforceMorningStandup,
    enforceWeeklyRetro: settings.enforceWeeklyRetro,
    ...overrides,
  }
}

export function getEffectiveSwizSettings(
  settings: SwizSettings,
  sessionId?: string | null,
  projectSettings?: ProjectSwizSettings | null
): EffectiveSwizSettings {
  const base = buildBaseSettings(settings, projectSettings)

  if (sessionId && settings.sessions[sessionId]) {
    const s = settings.sessions[sessionId]!
    return {
      ...base,
      autoContinue: s.autoContinue ?? base.autoContinue,
      ambitionMode: s.ambitionMode ?? base.ambitionMode,
      collaborationMode: s.collaborationMode ?? base.collaborationMode,
      autoSteerTranscriptWatching:
        s.autoSteerTranscriptWatching ?? base.autoSteerTranscriptWatching,
      speak: s.speak ?? base.speak,
      prMergeMode: typeof s.prMergeMode === "boolean" ? s.prMergeMode : base.prMergeMode,
      source: "session",
    }
  }
  return { ...base, source: "global" }
}

/** Which configuration tier actually supplied an effective value. */
export type SettingSourceTier = "session" | "project" | "user" | "default"

export interface SettingSourceInputs {
  /** Keys physically present in the global file, from `readGlobalExplicitSettingKeys`. */
  globalExplicitKeys: ReadonlySet<string>
  projectSettings?: ProjectSwizSettings | null
  /** The resolved session's own overrides, when a session scope is in play. */
  sessionSettings?: object | null
}

/**
 * The tier that won for one setting key, following the existing session > project > global
 * precedence and falling through to `default` when no tier set it explicitly.
 *
 * `EffectiveSwizSettings.source` is a single label for the whole object, so it cannot answer this
 * per key: it reports `"global"` for a non-session result even when project overrides were
 * merged in, which is why `settings show` labelled project values and built-in defaults alike as
 * `(user)` (#900).
 *
 * A tier counts as the source when it holds the key explicitly, including when the stored value
 * happens to equal the default — an explicit choice still comes from the file that states it.
 */
export function resolveSettingSourceTier(
  key: string,
  inputs: SettingSourceInputs
): SettingSourceTier {
  const session = inputs.sessionSettings as Record<string, unknown> | null | undefined
  if (session && session[key] !== undefined) return "session"
  const project = inputs.projectSettings as Record<string, unknown> | null | undefined
  if (project && project[key] !== undefined) return "project"
  if (inputs.globalExplicitKeys.has(key)) return "user"
  return "default"
}

/** Display label for a source tier, matching the existing `settings show` vocabulary. */
export function settingSourceLabel(tier: SettingSourceTier): string {
  return `(${tier === "user" ? "user" : tier})`
}
