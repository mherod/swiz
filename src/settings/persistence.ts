import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { z } from "zod"
import { debugLog } from "../debug.ts"
import { ensureGitExclude } from "../git-helpers.ts"
import { getHomeDirOrNull } from "../home.ts"
import { type FileHookDef, type HookGroup, isInlineHookDef } from "../hook-types.ts"
import { CappedMap } from "../utils/capped-map.ts"
import { getLockPathForFile, withFileLock } from "../utils/file-lock.ts"
import { ensureProjectSettingsIgnored } from "./git-ignore"
import { deriveDefaultsFromRegistry, deriveSchemaShape } from "./registry"
import {
  ALL_STATUS_LINE_SEGMENTS,
  ambitionModeSchema,
  auditStrictnessSchema,
  collaborationModeSchema,
  migrateCiSettings,
  type ProjectSwizSettings,
  type SessionSwizSettings,
  type StateData,
  type StatusLineSegment,
  type SwizSettings,
  sessionSwizSettingsSchema,
  stateDataSchema,
} from "./types"

const LEGACY_DEFAULT_STATUS_LINE_SEGMENTS: readonly StatusLineSegment[] = [
  "repo",
  "git",
  "pr",
  "model",
  "ctx",
  "backlog",
  "mode",
  "flags",
  "time",
]

const PRE_METRICS_DEFAULT_STATUS_LINE_SEGMENTS: readonly StatusLineSegment[] = [
  "repo",
  "git",
  "pr",
  "model",
  "ctx",
  "state",
  "backlog",
  "mode",
  "flags",
  "time",
]

const PRE_TASKS_DEFAULT_STATUS_LINE_SEGMENTS: readonly StatusLineSegment[] = [
  "repo",
  "git",
  "pr",
  "model",
  "ctx",
  "state",
  "backlog",
  "metrics",
  "mode",
  "flags",
  "time",
]

const PRE_SKILLS_DEFAULT_STATUS_LINE_SEGMENTS: readonly StatusLineSegment[] = [
  "repo",
  "git",
  "pr",
  "model",
  "ctx",
  "state",
  "tasks",
  "backlog",
  "metrics",
  "mode",
  "flags",
  "time",
]

const PRE_CHECKS_DEFAULT_STATUS_LINE_SEGMENTS: readonly StatusLineSegment[] = [
  "repo",
  "git",
  "pr",
  "model",
  "ctx",
  "state",
  "tasks",
  "skills",
  "backlog",
  "metrics",
  "mode",
  "flags",
  "time",
]

const PRE_READS_DEFAULT_STATUS_LINE_SEGMENTS: readonly StatusLineSegment[] = [
  "repo",
  "git",
  "pr",
  "model",
  "ctx",
  "state",
  "tasks",
  "skills",
  "backlog",
  "checks",
  "metrics",
  "mode",
  "flags",
  "time",
]

const PRE_OWNERS_DEFAULT_STATUS_LINE_SEGMENTS: readonly StatusLineSegment[] = [
  "repo",
  "git",
  "pr",
  "model",
  "ctx",
  "state",
  "tasks",
  "skills",
  "backlog",
  "checks",
  "reads",
  "metrics",
  "mode",
  "flags",
  "time",
]

const PRE_PLUGINS_DEFAULT_STATUS_LINE_SEGMENTS: readonly StatusLineSegment[] = [
  "repo",
  "git",
  "pr",
  "model",
  "ctx",
  "state",
  "tasks",
  "skills",
  "backlog",
  "checks",
  "reads",
  "owners",
  "metrics",
  "mode",
  "flags",
  "time",
]

/**
 * DEFAULT_SETTINGS is derived from SETTINGS_REGISTRY defaults.
 * Non-registry fields (statusLineSegments, sessions) are added here.
 */
export const DEFAULT_SETTINGS: SwizSettings = {
  ...deriveDefaultsFromRegistry(),
  statusLineSegments: [...ALL_STATUS_LINE_SEGMENTS],
  sessions: {},
} as SwizSettings

const statusLineSegmentSchema = z.enum(ALL_STATUS_LINE_SEGMENTS)

/**
 * Behaviour-preserving migration for the autoTransition split (#689). A legacy
 * config that disabled the task-status completion shortcut via
 * `autoTransition: false` (back when that one key gated both project-state and
 * task-status) and carries no explicit `taskAutoTransition` inherits that value,
 * so the shortcut stays off after the keys were split. Runs before field parsing
 * so the inherited value survives into the parsed result.
 */
function inheritTaskAutoTransition(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw
  const obj = raw as Record<string, unknown>
  if (obj.taskAutoTransition === undefined && obj.autoTransition === false) {
    return { ...obj, taskAutoTransition: false }
  }
  return raw
}

/**
 * swizSettingsSchema is derived from SETTINGS_REGISTRY.
 * Each registry entry with a default generates a schema field.
 * Non-registry fields (statusLineSegments, sessions, disabledHooks) are added here.
 */
export const swizSettingsSchema: z.ZodType<SwizSettings> = z.preprocess(
  (raw) => inheritTaskAutoTransition(migrateCiSettings(raw)),
  z
    .object({
      ...deriveSchemaShape(),
      statusLineSegments: z
        .array(statusLineSegmentSchema)
        .catch([...ALL_STATUS_LINE_SEGMENTS])
        .transform(normalizeStatusLineSegments),
      sessions: z.record(z.string(), sessionSwizSettingsSchema).catch({}),
      disabledHooks: z.array(z.string().min(1)).optional().catch(undefined),
    })
    .transform((v) => v as unknown as SwizSettings)
)

const swizSettingsWithoutSessionsSchema = z.preprocess(
  (raw) => inheritTaskAutoTransition(migrateCiSettings(raw)),
  z
    .object({
      ...deriveSchemaShape(),
      statusLineSegments: z
        .array(statusLineSegmentSchema)
        .catch([...ALL_STATUS_LINE_SEGMENTS])
        .transform(normalizeStatusLineSegments),
      disabledHooks: z.array(z.string().min(1)).optional().catch(undefined),
    })
    .transform((v) => v as unknown as Omit<SwizSettings, "sessions">)
)

export interface ReadOptions {
  home?: string | undefined
  strict?: boolean | undefined
}

export interface WriteOptions {
  home?: string | undefined
}

function cloneDefaults(): SwizSettings {
  return { ...DEFAULT_SETTINGS, sessions: { ...DEFAULT_SETTINGS.sessions } }
}

const LEGACY_DEFAULT_SEGMENT_SETS = [
  LEGACY_DEFAULT_STATUS_LINE_SEGMENTS,
  PRE_METRICS_DEFAULT_STATUS_LINE_SEGMENTS,
  PRE_TASKS_DEFAULT_STATUS_LINE_SEGMENTS,
  PRE_SKILLS_DEFAULT_STATUS_LINE_SEGMENTS,
  PRE_CHECKS_DEFAULT_STATUS_LINE_SEGMENTS,
  PRE_READS_DEFAULT_STATUS_LINE_SEGMENTS,
  PRE_OWNERS_DEFAULT_STATUS_LINE_SEGMENTS,
  PRE_PLUGINS_DEFAULT_STATUS_LINE_SEGMENTS,
] as const

function isAnyLegacyDefault(segments: readonly StatusLineSegment[]): boolean {
  return LEGACY_DEFAULT_SEGMENT_SETS.some(
    (legacy) =>
      segments.length === legacy.length && legacy.every((segment) => segments.includes(segment))
  )
}

function normalizeStatusLineSegments(value: unknown): StatusLineSegment[] {
  if (!Array.isArray(value)) return DEFAULT_SETTINGS.statusLineSegments

  const valid = value.every(
    (s: unknown) =>
      typeof s === "string" && (ALL_STATUS_LINE_SEGMENTS as readonly string[]).includes(s)
  )
  if (!valid) return DEFAULT_SETTINGS.statusLineSegments

  const segments = value as StatusLineSegment[]
  if (isAnyLegacyDefault(segments)) return [...ALL_STATUS_LINE_SEGMENTS]
  return segments
}

const VALID_AMBITION_MODES = new Set(["standard", "aggressive", "creative", "reflective"])

function normalizeSessionSettings(value: unknown): SessionSwizSettings | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const obj = value as Record<string, any>
  const session: SessionSwizSettings = {}
  if (typeof obj.autoContinue === "boolean") session.autoContinue = obj.autoContinue
  if (typeof obj.prMergeMode === "boolean") session.prMergeMode = obj.prMergeMode
  if (typeof obj.autoSteerTranscriptWatching === "boolean") {
    session.autoSteerTranscriptWatching = obj.autoSteerTranscriptWatching
  }
  if (typeof obj.speak === "boolean") session.speak = obj.speak
  if (VALID_AMBITION_MODES.has(obj.ambitionMode as string)) {
    session.ambitionMode = obj.ambitionMode as SessionSwizSettings["ambitionMode"]
  }
  if (collaborationModeSchema.safeParse(obj.collaborationMode).success) {
    session.collaborationMode = obj.collaborationMode as import("./types").CollaborationMode
  }
  return session
}

function normalizeSettings(value: unknown): SwizSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return cloneDefaults()
  const obj = value as Record<string, any>
  const rawSessions = obj.sessions
  const sessions: Record<string, SessionSwizSettings> = {}

  if (rawSessions && typeof rawSessions === "object" && !Array.isArray(rawSessions)) {
    for (const [sessionId, sessionValue] of Object.entries(rawSessions)) {
      const normalized = normalizeSessionSettings(sessionValue)
      if (normalized) sessions[sessionId] = normalized
    }
  }

  return {
    ...swizSettingsWithoutSessionsSchema.parse(obj),
    sessions,
  }
}

export function getProjectSettingsPath(cwd: string): string {
  return join(cwd, ".swiz", "config.json")
}

/** Copy positive-number fields from obj into result. */
function applyPositiveNumberFields(
  obj: Record<string, any>,
  result: ProjectSwizSettings,
  keys: (keyof ProjectSwizSettings)[]
): void {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === "number" && val > 0) {
      ;(result as Record<string, any>)[key] = val
    }
  }
}

/** Copy boolean fields from obj into result. */
function applyBooleanFields(
  obj: Record<string, any>,
  result: ProjectSwizSettings,
  keys: (keyof ProjectSwizSettings)[]
): void {
  for (const key of keys) {
    if (typeof obj[key] === "boolean") {
      ;(result as Record<string, any>)[key] = obj[key]
    }
  }
}

/** Copy string-array fields from obj into result. */
function applyStringArrayFields(
  obj: Record<string, any>,
  result: ProjectSwizSettings,
  keys: (keyof ProjectSwizSettings)[]
): void {
  for (const key of keys) {
    if (
      Array.isArray(obj[key]) &&
      (obj[key] as unknown[]).every((v: unknown) => typeof v === "string")
    ) {
      ;(result as Record<string, any>)[key] = obj[key]
    }
  }
}

function parseDefaultBranch(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const branch = value.trim()
  return branch && !/\s/.test(branch) ? branch : undefined
}

function applySchemaFields(obj: Record<string, any>, result: ProjectSwizSettings): void {
  const idleDeliveryMinutes = z.number().int().min(0).max(1440).safeParse(obj.idleDeliveryMinutes)
  if (idleDeliveryMinutes.success) result.idleDeliveryMinutes = idleDeliveryMinutes.data
  for (const key of ["divergenceAdvisoryThreshold", "divergenceSteerThreshold"] as const) {
    const parsed = z.number().int().min(1).safeParse(obj[key])
    if (parsed.success) result[key] = parsed.data
  }
  const ambitionMode = ambitionModeSchema.safeParse(obj.ambitionMode)
  if (ambitionMode.success) result.ambitionMode = ambitionMode.data
  const collaborationMode = collaborationModeSchema.safeParse(obj.collaborationMode)
  if (collaborationMode.success) result.collaborationMode = collaborationMode.data
  const auditStrictness = auditStrictnessSchema.safeParse(obj.auditStrictness)
  if (auditStrictness.success) result.auditStrictness = auditStrictness.data
}

function applyHooksAndCategories(obj: Record<string, any>, result: ProjectSwizSettings): void {
  if (Array.isArray(obj.hooks)) {
    const validated = normalizeProjectHooks(obj.hooks as unknown[])
    if (validated.length > 0) result.hooks = validated
  }
}

function applyConcurrentDispatches(obj: Record<string, any>, result: ProjectSwizSettings): void {
  const maxDispatches = obj.transcriptMonitorMaxConcurrentDispatches
  if (
    typeof maxDispatches === "number" &&
    Number.isInteger(maxDispatches) &&
    maxDispatches >= 0 &&
    maxDispatches <= 64
  ) {
    result.transcriptMonitorMaxConcurrentDispatches = maxDispatches
  }
}

function normalizeProjectSettings(value: unknown): ProjectSwizSettings | null {
  value = migrateCiSettings(value)
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const obj = value as Record<string, any>
  const result: ProjectSwizSettings = {}

  const profile = obj.profile
  if (profile !== undefined) {
    const parsed = z.enum(["solo", "team", "strict"]).safeParse(profile)
    if (!parsed.success) return null
    result.profile = parsed.data
  }

  applyPositiveNumberFields(obj, result, [
    "trivialMaxFiles",
    "trivialMaxLines",
    "memoryLineThreshold",
    "memoryWordThreshold",
    "largeFileSizeKb",
    "dirtyWorktreeThreshold",
    "taskDurationWarningMinutes",
    "skillRecencyMaxTurns",
    "skillRecencyMaxAgeMinutes",
  ])

  applyConcurrentDispatches(obj, result)

  const defaultBranch = parseDefaultBranch(obj.defaultBranch)
  if (defaultBranch) result.defaultBranch = defaultBranch

  applySchemaFields(obj, result)
  applyBooleanFields(obj, result, [
    "autoContinue",
    "pushGate",
    "gitSandboxEnforcement",
    "qualityChecksGate",
    "speak",
    "suggestWebSearch",
    "autoSteerTranscriptWatching",
    "strictNoDirectMain",
    "trunkMode",
    "allowWorktrees",
    "autoPull",
    "ci",
    // Declared on ProjectSwizSettings and listed in PROJECT_OVERRIDABLE_KEYS, but missing
    // here, so a project `actionPlanMerge` was parsed away before it could reach the
    // resolver — the override was silently unreachable in both directions (#875).
    "actionPlanMerge",
  ])
  applyStringArrayFields(obj, result, ["disabledHooks", "plugins", "largeFileAllowPatterns"])
  applyHooksAndCategories(obj, result)
  return result
}

function applyHookArrayFields(h: Record<string, any>, def: FileHookDef): void {
  if (Array.isArray(h.stacks) && h.stacks.every((s: unknown) => typeof s === "string")) {
    def.stacks = h.stacks as string[]
  }
  if (
    Array.isArray(h.requiredSettings) &&
    h.requiredSettings.every((s: unknown) => typeof s === "string")
  ) {
    def.requiredSettings = h.requiredSettings as (keyof import("./types").EffectiveSwizSettings)[]
  }
}

function mapFileHookDef(h: Record<string, any>): FileHookDef {
  const def: FileHookDef = { file: h.file as string }
  if (typeof h.timeout === "number") def.timeout = h.timeout
  if (typeof h.async === "boolean") def.async = h.async
  if (h.asyncMode === "fire-and-forget" || h.asyncMode === "block-until-complete") {
    def.asyncMode = h.asyncMode
  }
  if (typeof h.condition === "string") def.condition = h.condition
  if (typeof h.cooldownSeconds === "number") def.cooldownSeconds = h.cooldownSeconds
  applyHookArrayFields(h, def)
  return def
}

/** Validate and normalize project-local hook groups from config JSON */
function normalizeProjectHooks(raw: unknown[]): HookGroup[] {
  const groups: HookGroup[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const g = item as Record<string, any>
    if (typeof g.event !== "string") continue
    if (!Array.isArray(g.hooks)) continue
    const hooks = (g.hooks as unknown[])
      .filter(
        (h): h is Record<string, any> =>
          !!h &&
          typeof h === "object" &&
          !Array.isArray(h) &&
          typeof (h as Record<string, any>).file === "string"
      )
      .map(mapFileHookDef)
    // Explicit empty groups are persisted installer state. Invalid entries still drop out.
    if (g.hooks.length > 0 && hooks.length === 0) continue
    groups.push({
      event: g.event,
      ...(typeof g.matcher === "string" ? { matcher: g.matcher } : {}),
      hooks,
    })
  }
  return groups
}

/**
 * Resolve project-local hook file paths relative to the project root.
 * Returns the resolved groups and any validation warnings for missing files.
 */
export function resolveProjectHooks(
  hooks: HookGroup[],
  projectRoot: string
): { resolved: HookGroup[]; warnings: string[] } {
  const warnings: string[] = []
  const resolved = hooks
    .map((g) => ({
      ...g,
      hooks: g.hooks
        .filter((h) => {
          if (isInlineHookDef(h)) return true // no file to validate
          const absPath = isAbsolute(h.file) ? h.file : join(projectRoot, h.file)
          if (!existsSync(absPath)) {
            warnings.push(`Project hook file not found: ${h.file} (resolved to ${absPath})`)
            return false
          }
          return true
        })
        .map((h) => {
          if (isInlineHookDef(h)) return h
          return { ...h, file: isAbsolute(h.file) ? h.file : join(projectRoot, h.file) }
        }),
    }))
    .filter((g) => g.hooks.length > 0)
  return { resolved, warnings }
}

export function getStatePath(cwd: string): string {
  return join(cwd, ".swiz", "state.json")
}

export async function readStateData(cwd: string): Promise<StateData | null> {
  const path = getStatePath(cwd)
  const file = Bun.file(path)
  if (!(await file.exists())) return null
  try {
    const result = stateDataSchema.safeParse(await file.json())
    return result.success ? result.data : null
  } catch {
    return null
  }
}

export async function readProjectState(
  cwd: string
): Promise<import("./types").ProjectState | null> {
  const data = await readStateData(cwd)
  return data?.state ?? null
}

export async function writeProjectState(
  cwd: string,
  state: import("./types").ProjectState,
  sessionId?: string
): Promise<void> {
  const path = getStatePath(cwd)
  await mkdir(dirname(path), { recursive: true })

  const appendTransition = async (): Promise<void> => {
    const existing = await readStateData(cwd)
    const previousState = existing?.state ?? null
    // A same-state write is not a transition: recording it would reset the
    // current-state age and re-announce a stale change to peer sessions.
    if (previousState === state) return
    const history = existing?.stateHistory ?? []
    history.push({
      from: previousState,
      to: state,
      timestamp: new Date().toISOString(),
      sessionId: sessionId?.trim() || undefined,
    })
    await Bun.write(path, `${JSON.stringify({ state, stateHistory: history }, null, 2)}\n`)
  }

  try {
    // Serialize the read-modify-write: two sessions transitioning concurrently
    // otherwise drop stateHistory entries or tear the file (issue #848). The
    // read happens inside the lock so each writer sees the previous one's entry.
    await withFileLock(getLockPathForFile(path), appendTransition, 2_000)
  } catch {
    // Lock unavailable (stale holder or contention past the timeout): the
    // transition must still land — an occasional unserialized write beats a
    // dropped one, which is exactly the pre-lock behaviour. Logged so the
    // fallback frequency is observable rather than silent.
    debugLog(`writeProjectState: lock unavailable for ${path}; falling back to unserialized write`)
    await appendTransition()
  }
  await ensureGitExclude(cwd, ".swiz/")
}

function parseProjectSettingsForWrite(source: string, path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(source)
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected a JSON object")
    }
    return parsed as Record<string, unknown>
  } catch (error) {
    throw new Error(
      `Invalid project settings at ${path}. Repair the file to contain a valid JSON object before retrying.`,
      { cause: error }
    )
  }
}

export async function writeProjectSettings(
  cwd: string,
  updates: Partial<ProjectSwizSettings>
): Promise<string> {
  const path = getProjectSettingsPath(cwd)
  let source: string | undefined
  try {
    source = await Bun.file(path).text()
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
      throw new Error(
        `Cannot read project settings at ${path}. Repair the file or its permissions before retrying.`,
        { cause: error }
      )
    }
  }
  const existing = migrateCiSettings(
    source === undefined ? {} : parseProjectSettingsForWrite(source, path)
  ) as Record<string, unknown>
  await ensureProjectSettingsIgnored(cwd)
  await mkdir(dirname(path), { recursive: true })
  if (source !== undefined) await Bun.write(`${path}.bak`, source)
  await Bun.write(path, JSON.stringify({ ...existing, ...updates }, null, 2))
  invalidateProjectSettingsCache(path)
  await ensureGitExclude(cwd, ".swiz/")
  return path
}

// ─── Project settings TTL cache ─────────────────────────────────────────────

const PROJECT_SETTINGS_TTL_MS = 5_000

interface ProjectSettingsCacheEntry {
  value: ProjectSwizSettings | null
  expiresAt: number
}

const _projectSettingsCache = new CappedMap<string, ProjectSettingsCacheEntry>(200)

function invalidateProjectSettingsCache(path: string): void {
  _projectSettingsCache.delete(path)
}

// ─── Project settings I/O ────────────────────────────────────────────────────

export async function readProjectSettings(
  cwd: string,
  options: ReadOptions = {}
): Promise<ProjectSwizSettings | null> {
  const path = getProjectSettingsPath(cwd)

  if (!options.strict) {
    const cached = _projectSettingsCache.get(path)
    if (cached && Date.now() < cached.expiresAt) return cached.value
  }

  const file = Bun.file(path)
  if (!(await file.exists())) {
    _projectSettingsCache.set(path, {
      value: null,
      expiresAt: Date.now() + PROJECT_SETTINGS_TTL_MS,
    })
    return null
  }
  try {
    const value = normalizeProjectSettings(await file.json())
    _projectSettingsCache.set(path, { value, expiresAt: Date.now() + PROJECT_SETTINGS_TTL_MS })
    return value
  } catch {
    _projectSettingsCache.set(path, {
      value: null,
      expiresAt: Date.now() + PROJECT_SETTINGS_TTL_MS,
    })
    return null
  }
}

export function getSwizSettingsPath(home = getHomeDirOrNull()): string | null {
  if (!home) return null
  return join(home, ".swiz", "settings.json")
}

// ─── Settings TTL cache ──────────────────────────────────────────────────────

const SETTINGS_TTL_MS = 5_000

interface SettingsCacheEntry {
  value: SwizSettings
  expiresAt: number
}

const _settingsCache = new Map<string, SettingsCacheEntry>()

export function invalidateSettingsCache(path: string): void {
  _settingsCache.delete(path)
}

// ─── Settings I/O ────────────────────────────────────────────────────────────

function cacheAndReturn(path: string, value: SwizSettings, strict?: boolean): SwizSettings {
  if (!strict) _settingsCache.set(path, { value, expiresAt: Date.now() + SETTINGS_TTL_MS })
  return value
}

/**
 * Top-level keys physically present in the global settings file.
 *
 * `readSwizSettings` runs the file through `swizSettingsSchema`, which materialises every
 * default, so a key being present on the returned object proves nothing about whether the user
 * ever set it. Provenance reporting needs the pre-schema shape to tell an explicit global value
 * apart from a built-in default (#900). Returns an empty set when there is no file or it cannot
 * be read — both mean "nothing was explicitly set globally".
 */
export async function readGlobalExplicitSettingKeys(home?: string): Promise<Set<string>> {
  const path = getSwizSettingsPath(home)
  if (!path) return new Set()
  const file = Bun.file(path)
  if (!(await file.exists())) return new Set()
  try {
    const raw: unknown = await file.json()
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return new Set()
    return new Set(Object.keys(migrateCiSettings(raw) as Record<string, unknown>))
  } catch {
    return new Set()
  }
}

export async function readSwizSettings(options: ReadOptions = {}): Promise<SwizSettings> {
  const path = getSwizSettingsPath(options.home)
  if (!path) return cloneDefaults()

  if (!options.strict) {
    const cached = _settingsCache.get(path)
    if (cached && Date.now() < cached.expiresAt) return cached.value
  }

  const file = Bun.file(path)
  if (!(await file.exists())) return cacheAndReturn(path, cloneDefaults(), options.strict)

  try {
    return cacheAndReturn(
      path,
      swizSettingsSchema.parse(await file.json()) as SwizSettings,
      options.strict
    )
  } catch (error) {
    if (options.strict)
      throw new Error(`Failed to parse swiz settings at ${path}: ${String(error)}`)
    return cacheAndReturn(path, cloneDefaults())
  }
}

export async function writeSwizSettings(
  settings: SwizSettings,
  options: WriteOptions = {}
): Promise<string> {
  const path = getSwizSettingsPath(options.home)
  if (!path) throw new Error("HOME is not set; cannot write swiz settings.")

  await mkdir(dirname(path), { recursive: true })
  const file = Bun.file(path)
  if (await file.exists()) await Bun.write(`${path}.bak`, file)
  await Bun.write(path, `${JSON.stringify(normalizeSettings(settings), null, 2)}\n`)
  invalidateSettingsCache(path)
  return path
}
