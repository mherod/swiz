/**
 * Shared dispatch execution — runs the full dispatch flow given a pre-read
 * payload string, returning the hook response object.
 *
 * Used by both the CLI `swiz dispatch` command and the daemon `/dispatch`
 * endpoint so that both paths execute identical logic.
 */

import { randomUUID } from "node:crypto"
import { merge, orderBy, unset } from "lodash-es"
import {
  agentHasTaskListToolForHookPayload,
  detectCurrentAgentFromHookPayload,
  shouldEnforceIncompleteTasksForHookPayload,
  taskToolNameForHookPayload,
} from "../agent-paths.ts"
import type { GuardianReviewContext } from "../guardian-review.ts"
import { enrichPayloadWithGuardianHistory } from "../guardian-review-history.ts"
import { getHomeDirOrNull } from "../home.ts"
import type { HookLogEntry } from "../hook-log.ts"
import { appendHookLogs } from "../hook-log.ts"
import { tryReplayPendingMutations } from "../issue-store-replay.ts"
import { DISPATCH_TIMEOUTS, type HookGroup, hookIdentifier, manifest } from "../manifest.ts"
import { loadAllPlugins } from "../plugins.ts"
import { type RepositoryCapability, resolveRepositoryCapability } from "../repository-capability.ts"
import type { HookOutput } from "../schemas.ts"
import {
  type EffectiveSwizSettings,
  getEffectiveSwizSettings,
  type ProjectState,
  type ProjectSwizSettings,
  readProjectSettings,
  readStateData,
  readSwizSettings,
  resolveProjectHooks,
  type StateHistoryEntry,
} from "../settings.ts"
import { type IdleSecondsProvider, resolveSessionStopMode } from "../stop-continuation.ts"
import { renderStopFinding } from "../stop-feedback.ts"
import { syncCodexUpdatePlanFromTranscriptSummary } from "../tasks/codex-update-plan.ts"
import {
  isBannedBrowserTool,
  isMarkdownOnlyFileReadPayload,
  isSkillMdOnlyFileEditPayload,
} from "../tool-matchers.ts"
import {
  type CurrentSessionToolUsage,
  computeTranscriptSummary,
  registerDispatchSessionLines,
  releaseDispatchSessionLines,
  type TranscriptSummary,
} from "../transcript-summary.ts"
import { type BatteryReader, lowBatteryLevel, MIN_BATTERY_PERCENT } from "../utils/battery-level.ts"
import { getEffectiveSwizSettingsForToolHook } from "../utils/hook-effective-settings.ts"
import { releaseSessionBranches, stopBranchLookups } from "../utils/session-branch-ownership.ts"
import { checkIncompleteTasks } from "../utils/stop-incomplete-tasks-core.ts"
import { type HookContextRewriter, humaniseHookContext } from "./context-humanise.ts"
import { injectDeadlineContext } from "./deadline-context.ts"
import { dispatchToolUseId, ensureDispatchId } from "./dispatch-id.ts"
import {
  assertDispatchInboundNotParseError,
  assertEnrichedDispatchPayloadRecord,
  assertNormalizedDispatchPayload,
  coerceDispatchAgentEnvelopeInPlace,
  parseDispatchPayloadString,
  parseValidatedAgentDispatchWireJson,
} from "./dispatch-zod-surfaces.ts"
import { applyDispatchEnv, type HookExecution, isDeny } from "./engine.ts"
import { GIT_HOOK_EVENTS } from "./git-hook-events.ts"
import {
  applyHookSettingFilters,
  countHooks,
  DISPATCH_ROUTES,
  groupMatches,
  log,
  logHeader,
  withLogBuffer,
} from "./index.ts"
import { checkIssueScope } from "./issue-scope.ts"
import { backfillPayloadDefaults } from "./payload-backfill.ts"
import { normalizeAgentHookPayload } from "./payload-normalize.ts"
import { sessionUsageKey } from "./session-usage-key.ts"
import { injectProjectStateProvenance } from "./state-provenance.ts"
import {
  offerStopReport,
  readStopReports,
  repeatedStopHooks,
  reportedStopMessage,
} from "./stop-issue-reports.ts"
import {
  isStopLikeDispatchEvent,
  mergeLifecycleStopAdvisory,
  normalizeStopDispatchResponseInPlace,
} from "./stop-response.ts"
import { STRATEGY_REGISTRY } from "./strategies.ts"
import { isSubagentSession } from "./subagent-detect.ts"
import {
  addDispatchStageDuration,
  type DispatchStageDurations,
  type DispatchTimingSnapshot,
} from "./timing.ts"

// ─── Enriched dispatch payload type ───────────────────────────────────────────

/**
 * Dispatch payload enriched with typed fields injected during dispatch execution.
 * Extends the base agent payload with settings, state, and transcript metadata.
 */
export interface EnrichedDispatchPayload extends Record<string, unknown> {
  /** Agent-supplied or normalized fields from the inbound event. */
  [key: string]: unknown
  /** Effective settings resolved from global+project+session configuration. */
  _effectiveSettings?: EffectiveSwizSettings
  /** Current project state (planning/developing/reviewing/addressing-feedback) or null if not set. */
  _projectState?: ProjectState | null
  _projectStateTransition?: StateHistoryEntry | null
  /** Current session tool invocation counts and skill names. */
  _currentSessionToolUsage?: CurrentSessionToolUsage
  /** Pre-parsed transcript metadata (tool calls, commands, skills, elapsed time). */
  _transcriptSummary?: TranscriptSummary
  /** Daemon-local lookup key for raw session lines omitted from the serialized payload. */
  _transcriptSessionLinesKey?: string
  /** Epoch ms of the last user message for this session (daemon hot-cache fast path). */
  _lastUserMessageAt?: number
  /** Trusted Codex escalation metadata derived from the current transcript tool call. */
  _guardianReview?: GuardianReviewContext
  /**
   * Repository facts verified by dispatch for this event.
   *
   * Swiz-authored only — any inbound value is stripped before enrichment, so a
   * hook can trust this where it cannot trust agent-supplied fields. Exposed for
   * the sibling hook migrations under #747; no hook consumes it yet.
   */
  _repositoryCapability?: RepositoryCapability
}

// ─── Constants ────────────────────────────────────────────────────────────────

/** Grace period added to DISPATCH_TIMEOUTS before the hard dispatch-level cutoff (ms).
 *  This accounts for setup overhead (manifest loading, payload enrichment, etc.). */
const DISPATCH_TIMEOUT_GRACE_MS = 5_000

/** Sentinel used to detect dispatch-level timeout via Promise.race. */
const DISPATCH_TIMEOUT_SENTINEL = Symbol("dispatch-timeout")

// ─── Helpers (shared with CLI command) ────────────────────────────────────────

const TOOL_NAME_OPTIONAL_EVENTS = new Set([
  "sessionStart",
  "sessionEnd",
  "subagentStart",
  "subagentStop",
  "userPromptSubmit",
  "stop",
  "preCommit",
  "commitMsg",
  "prePush",
  "notification",
  "taskCreated",
  "taskCompleted",
])

export function parsePayload(payloadStr: string): {
  payload: Record<string, any>
  parseError: boolean
} {
  return parseDispatchPayloadString(payloadStr)
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 3)}...` : s
}

const TOOL_INPUT_EXTRACTORS: Array<(i: Record<string, any>) => string | undefined> = [
  (i) => (typeof i.subject === "string" ? truncate(i.subject, 60) : undefined),
  (i) => {
    if (typeof i.taskId !== "string") return undefined
    const parts = [`#${i.taskId}`]
    if (typeof i.status === "string") parts.push(i.status)
    return parts.join(" -> ")
  },
  (i) =>
    typeof i.skill === "string"
      ? typeof i.args === "string"
        ? `${i.skill} ${i.args}`
        : i.skill
      : undefined,
  (i) => {
    const v = (i.path ?? i.file_path ?? i.file ?? i.filePath) as string | undefined
    return typeof v === "string" ? v : undefined
  },
  (i) => (typeof i.command === "string" ? truncate(i.command, 80) : undefined),
  (i) => (typeof i.pattern === "string" ? i.pattern : undefined),
  (i) => (typeof i.query === "string" ? truncate(i.query, 60) : undefined),
  (i) => (typeof i.content === "string" ? `${i.content.length} chars` : undefined),
  (i) =>
    typeof i.old_string === "string"
      ? `replacing ${i.old_string.split("\n").length} lines`
      : undefined,
]

export function summarizeToolInput(input: Record<string, any> | undefined): string {
  if (!input) return ""
  for (const extract of TOOL_INPUT_EXTRACTORS) {
    const result = extract(input)
    if (result !== undefined) return result
  }
  return ""
}

export function getHookContext(
  canonicalEvent: string,
  payload: Record<string, any>
): { toolName: string | undefined; trigger: string | undefined } {
  const toolName = (payload.tool_name ?? payload.toolName) as string | undefined
  // Native SessionStart events carry "startup" or "compact" in source.
  const trigger =
    canonicalEvent === "sessionStart"
      ? ((payload.trigger ?? payload.source ?? payload.hook_event_name) as string | undefined)
      : undefined
  return { toolName, trigger }
}

interface CombinedManifestResult {
  manifest: HookGroup[]
  projectSettings: ProjectSwizSettings | null
}

async function loadPluginHooks(settings: ProjectSwizSettings, cwd: string): Promise<HookGroup[]> {
  if (!settings.plugins?.length) return []
  const pluginResults = await loadAllPlugins(settings.plugins, cwd)
  for (const result of pluginResults) {
    if (result.error) log(`   ⚠ plugin ${result.name}: ${result.error}`)
  }
  const pluginHooks = pluginResults.flatMap((r) => r.hooks)
  if (pluginHooks.length > 0) log(`   loaded ${pluginHooks.length} plugin hook group(s)`)
  return pluginHooks
}

function loadProjectHooks(settings: ProjectSwizSettings, cwd: string): HookGroup[] {
  if (!settings.hooks?.length) return []
  const { resolved, warnings } = resolveProjectHooks(settings.hooks, cwd)
  for (const warning of warnings) log(`   ⚠ ${warning}`)
  if (resolved.length > 0) log(`   loaded ${resolved.length} project-local hook group(s)`)
  return resolved
}

async function loadCombinedManifest(cwd: string): Promise<CombinedManifestResult> {
  const projectSettings = await readProjectSettings(cwd)
  if (!projectSettings) return { manifest: [...manifest], projectSettings }

  const pluginHooks = await loadPluginHooks(projectSettings, cwd)
  const projectHooks = loadProjectHooks(projectSettings, cwd)
  return {
    manifest: [...manifest, ...pluginHooks, ...projectHooks],
    projectSettings,
  }
}

interface EnrichPayloadOptions {
  payload: Record<string, any>
  signal: AbortSignal
  summaryProvider?: (path: string) => Promise<TranscriptSummary | null>
  currentSessionToolUsageProvider?: (
    sessionId: string,
    transcriptPath?: string
  ) => Promise<CurrentSessionToolUsage | null>
  lastUserMessageAtProvider?: (sessionId: string) => number | null
  disableTranscriptSummaryFallback?: boolean
}

interface EnrichedPayloadResult {
  payloadStr: string
  transcriptSessionLinesKey?: string
}

async function applyUsageAndGuardianEnrichment(
  payload: Record<string, any>,
  usage: CurrentSessionToolUsage | null,
  summary: TranscriptSummary | null,
  signal: AbortSignal
): Promise<void> {
  const guardianReview = await enrichPayloadWithGuardianHistory(payload, summary, signal)
  if (guardianReview) {
    log(`   guardian review requested: prior sandbox attempt ${guardianReview.priorSandboxAttempt}`)
  }
  if (usage) {
    payload._currentSessionToolUsage = usage
    log(
      `   current-session usage: ${usage.toolNames.length} tools, ${usage.skillInvocations.length} skills`
    )
  }
}

function applyLastUserMessageAt(
  payload: Record<string, any>,
  provider?: (sessionId: string) => number | null,
  sessionId?: string
): void {
  if (!provider || !sessionId) return
  const at = provider(sessionId)
  if (typeof at === "number" && Number.isFinite(at)) payload._lastUserMessageAt = at
}

function applyTranscriptSummaryEnrichment(
  payload: Record<string, any>,
  summary: TranscriptSummary | null,
  disableTranscriptSummaryFallback?: boolean
): string | undefined {
  if (!summary) {
    if (disableTranscriptSummaryFallback) {
      log(`   [warn] transcript summary unavailable (fallback disabled, no provider)`)
    }
    return undefined
  }

  let key: string | undefined
  if (disableTranscriptSummaryFallback) {
    key = randomUUID()
    registerDispatchSessionLines(key, summary.sessionLines)
    payload._transcriptSessionLinesKey = key
    payload._transcriptSummary = { ...summary, sessionLines: [] }
  } else {
    payload._transcriptSummary = summary
  }
  log(`   transcript: ${summary.toolCallCount} tools, ${summary.bashCommands.length} cmds`)
  return key
}

async function enrichPayloadForHooks(opts: EnrichPayloadOptions): Promise<EnrichedPayloadResult> {
  const {
    payload,
    signal,
    summaryProvider,
    currentSessionToolUsageProvider,
    lastUserMessageAtProvider,
    disableTranscriptSummaryFallback,
  } = opts
  signal.throwIfAborted()

  // payload is a per-dispatch working copy — mutate directly instead of
  // deep-cloning via merge({}, enriched, ...) which copies the entire object
  // graph including the large _env field on every call.
  const transcriptPath = payload.transcript_path as string | undefined
  const sessionId = typeof payload.session_id === "string" ? payload.session_id : undefined

  const agentId = typeof payload.agent_id === "string" ? payload.agent_id : undefined
  const usagePromise =
    currentSessionToolUsageProvider && sessionId
      ? currentSessionToolUsageProvider(sessionUsageKey(sessionId, agentId), transcriptPath)
      : Promise.resolve(null)
  const summaryPromise = resolveTranscriptSummary(
    transcriptPath,
    summaryProvider,
    disableTranscriptSummaryFallback
  )

  const [usage, summary] = await Promise.all([usagePromise, summaryPromise])
  signal.throwIfAborted()
  await applyUsageAndGuardianEnrichment(payload, usage, summary, signal)
  applyLastUserMessageAt(payload, lastUserMessageAtProvider, sessionId)
  const transcriptSessionLinesKey = applyTranscriptSummaryEnrichment(
    payload,
    summary,
    disableTranscriptSummaryFallback
  )

  try {
    signal.throwIfAborted()
    await syncCodexUpdatePlanForHooks(payload, summary)
    return {
      payloadStr: JSON.stringify(assertEnrichedDispatchPayloadRecord(payload)),
      transcriptSessionLinesKey,
    }
  } catch (error) {
    if (transcriptSessionLinesKey) releaseDispatchSessionLines(transcriptSessionLinesKey)
    throw error
  }
}

async function syncCodexUpdatePlanForHooks(
  payload: Record<string, any>,
  summary: TranscriptSummary | null
): Promise<void> {
  const codexPlanSync = await syncCodexUpdatePlanFromTranscriptSummary(payload, summary)
  if (!codexPlanSync || codexPlanSync.snapshots === 0) return

  log(
    `   codex update_plan sync: ${codexPlanSync.created} created, ` +
      `${codexPlanSync.updated} updated, ${codexPlanSync.cancelled} cancelled`
  )
}

async function resolveTranscriptSummary(
  transcriptPath: string | undefined,
  summaryProvider: EnrichPayloadOptions["summaryProvider"],
  disableFallback: boolean | undefined
): Promise<TranscriptSummary | null> {
  if (!transcriptPath) return null
  if (summaryProvider) return summaryProvider(transcriptPath)
  if (disableFallback) return null
  return computeTranscriptSummary(transcriptPath)
}

// ─── Main entry point ─────────────────────────────────────────────────────────

export interface DispatchRequest {
  canonicalEvent: string
  hookEventName: string
  payloadStr: string
  /** Pre-parsed+normalized payload from CLI local fallback — skips reparse when provided. */
  preParsedPayload?: Record<string, any>
  /**
   * GitHub-related hooks run only when this trusted caller flag is true.
   * When true, fire-and-forget async file hooks use the worker pool and are awaited;
   * fire-and-forget inline hooks are also awaited. Does not change
   * `asyncMode: "block-until-complete"` hooks (they always run in the sync pipeline).
   */
  daemonContext?: boolean
  /** Optional cached transcript summary provider (injected by daemon). */
  transcriptSummaryProvider?: (path: string) => Promise<TranscriptSummary | null>
  /** Optional daemon-backed provider for current-session tool/skill usage. */
  currentSessionToolUsageProvider?: (
    sessionId: string,
    transcriptPath?: string
  ) => Promise<CurrentSessionToolUsage | null>
  /** Optional daemon-backed provider for the session's last user-message time (epoch ms). */
  lastUserMessageAtProvider?: (sessionId: string) => number | null
  /** When true, skip the default file-backed transcript summary enrichment. */
  disableTranscriptSummaryFallback?: boolean
  /** Optional cached manifest provider (injected by daemon to skip cold manifest rebuild). */
  manifestProvider?: (cwd: string) => Promise<HookGroup[]>
  /** Optional daemon-backed repository capability provider. */
  repositoryCapabilityProvider?: (cwd: string) => Promise<RepositoryCapability>
  /** Optional replay seam for tests; production uses the canonical replay entrypoint. */
  replayPendingMutations?: (cwd: string, capability: RepositoryCapability) => Promise<void>
  /** Optional lifecycle callback for in-flight dispatch tracking. */
  onDispatchLifecycle?: (update: DispatchLifecycleUpdate) => void
  /** Optional abort signal from the caller (e.g. daemon request timeout).
   *  When fired, all running hook processes are SIGTERM'd and the dispatch
   *  returns early with a timeout error. */
  signal?: AbortSignal
  /** Test-only seam: resolve global settings from this home dir instead of
   *  `process.env.HOME`. Lets tests inject settings without mutating shared
   *  global env (avoids `--concurrent` races). Unset in production. */
  settingsHomeOverride?: string
  /** Injectable text rewrite for deterministic dispatch tests; unset in production. */
  hookContextRewriter?: HookContextRewriter
  /** Trusted task context prepared by the daemon, merged before humanising. */
  lifecycleStopAdvisory?: string
  /** Injectable device input idle probe; production samples macOS at each stop event. */
  idleSecondsProvider?: IdleSecondsProvider
  /** Trusted system probe. Never take battery readings from the agent payload. */
  batteryReader?: BatteryReader
}

export interface DispatchResult {
  response: Record<string, any>
  timing: DispatchTimingSnapshot
}

export interface DispatchLifecycleUpdate {
  phase: "start" | "end"
  requestId: string
  canonicalEvent: string
  hookEventName: string
  cwd: string
  sessionId: string | null
  hooks: string[]
  startedAt: number
  toolName?: string
  toolInputSummary?: string
}

function logPayloadDiagnostics(
  payloadStr: string,
  payload: Record<string, any>,
  canonicalEvent: string
): void {
  if (payloadStr.length === 0) {
    log(`   ⚠ EMPTY STDIN — no payload received from agent`)
    return
  }
  const keys = orderBy(Object.keys(payload), [(key) => key], ["asc"])
  log(`   keys: ${keys.join(", ")}`)
  if (!payload.session_id) log(`   ⚠ missing session_id`)
  if (!TOOL_NAME_OPTIONAL_EVENTS.has(canonicalEvent) && !payload.tool_name && !payload.toolName) {
    log(`   ⚠ missing tool_name`)
  }
  const inferred = payload._inferredFields
  if (Array.isArray(inferred) && inferred.length > 0) {
    log(`   ⚠ inferred fields: ${inferred.join(", ")} — upstream agent sent incomplete payload`)
  }
}

/**
 * Execute the full dispatch flow for a single hook event.
 *
 * This is the shared core used by both `swiz dispatch` (CLI) and the daemon
 * `/dispatch` endpoint. It parses the payload, loads the manifest, matches
 * hook groups, and runs the appropriate strategy.
 *
 * Execution returns data. CLI and HTTP adapters own response emission.
 */
interface DispatchContext {
  canonicalEvent: string
  hookEventName: string
  payload: Record<string, any>
  payloadStr: string
  cwd: string
  toolName: string | undefined
  trigger: string | undefined
  agentId: string | null
  settingsHomeOverride: string | undefined
  daemonContext: boolean
  /** Verified once per dispatch, then reused by the non-git check and replay. */
  repositoryCapability: RepositoryCapability
}

async function buildDispatchContext(
  req: DispatchRequest,
  stageDurations: DispatchStageDurations
): Promise<DispatchContext> {
  const { canonicalEvent, hookEventName, payloadStr, preParsedPayload } = req

  let payload: Record<string, any>
  if (preParsedPayload) {
    payload = preParsedPayload
  } else {
    const parsed = parsePayload(payloadStr)
    assertDispatchInboundNotParseError(canonicalEvent, parsed.parseError)
    payload = parsed.payload
    normalizeAgentHookPayload(payload)
  }
  await backfillPayloadDefaults(payload, { daemonContext: req.daemonContext })
  const validated = assertNormalizedDispatchPayload(canonicalEvent, payload)
  for (const k of Object.keys(payload)) unset(payload, k)
  merge(payload, validated)
  // An inbound flag must never suppress the registered task check.
  unset(payload, "_fastPathTaskScanComplete")
  // SessionEnd has no required hook group and may arrive from outside the checkout.
  if (canonicalEvent === "sessionEnd") {
    await releaseSessionBranches(payload).catch(() => log("Could not release branch leases"))
  }
  const { toolName, trigger } = getHookContext(canonicalEvent, payload)
  const agentId = detectCurrentAgentFromHookPayload(payload)?.id ?? null

  logHeader(canonicalEvent, hookEventName, toolName, trigger)
  log(`   payload: ${payloadStr.length} bytes`)
  logPayloadDiagnostics(payloadStr, payload, canonicalEvent)

  const cwd = (payload.cwd as string) ?? process.cwd()

  // Resolve the repository once here so every downstream consumer — the non-git
  // short-circuit, pending-mutation replay, and the enriched payload handed to
  // hooks — reads the same verified answer instead of re-probing git.
  const repositoryStartedAt = performance.now()
  const repositoryCapability = req.repositoryCapabilityProvider
    ? await req.repositoryCapabilityProvider(cwd)
    : await resolveRepositoryCapability(cwd)
  addDispatchStageDuration(stageDurations, "repository", performance.now() - repositoryStartedAt)
  // Assign unconditionally, overwriting anything the agent sent under this key.
  // A payload claiming `isRepo: false` would otherwise skip every hook.
  ;(payload as EnrichedDispatchPayload)._repositoryCapability = repositoryCapability

  return {
    canonicalEvent,
    hookEventName,
    payload,
    payloadStr,
    cwd,
    toolName,
    trigger,
    agentId,
    settingsHomeOverride: req.settingsHomeOverride,
    daemonContext: req.daemonContext === true,
    repositoryCapability,
  }
}

interface ResolvedGroups {
  filteredGroups: HookGroup[]
  projectSettings: ProjectSwizSettings | null | undefined
}

async function resolveFilteredGroups(
  ctx: DispatchContext,
  manifestProvider?: DispatchRequest["manifestProvider"]
): Promise<ResolvedGroups> {
  let combinedManifest: HookGroup[]
  let preloadedProjectSettings: ProjectSwizSettings | null | undefined

  if (manifestProvider) {
    const [manifestSnapshot, projectSettingsSnapshot] = await Promise.all([
      manifestProvider(ctx.cwd),
      readProjectSettings(ctx.cwd),
    ])
    combinedManifest = manifestSnapshot
    preloadedProjectSettings = projectSettingsSnapshot
  } else {
    const result = await loadCombinedManifest(ctx.cwd)
    combinedManifest = result.manifest
    preloadedProjectSettings = result.projectSettings
  }

  const eventGroups = combinedManifest.filter((g) => g.event === ctx.canonicalEvent)
  const matchingGroups = eventGroups.filter((g) =>
    groupMatches(g, ctx.toolName, ctx.trigger, ctx.payload)
  )
  const filteredGroups = await applyHookSettingFilters(
    matchingGroups,
    ctx.payload,
    preloadedProjectSettings,
    { daemonContext: ctx.daemonContext }
  )

  log(`   matched ${matchingGroups.length} group(s) from ${eventGroups.length} total`)
  const skippedHooks = countHooks(matchingGroups) - countHooks(filteredGroups)
  if (skippedHooks > 0) {
    log(`   skipped ${skippedHooks} hook(s) (execution context or settings)`)
  }
  return { filteredGroups, projectSettings: preloadedProjectSettings }
}

function buildLifecycleEvent(
  phase: "start" | "end",
  ctx: DispatchContext,
  filteredGroups: HookGroup[],
  requestId: string,
  startedAt: number
): Parameters<NonNullable<DispatchRequest["onDispatchLifecycle"]>>[0] {
  const requestedHooks = filteredGroups.flatMap((group) =>
    group.hooks.map((hook) => hookIdentifier(hook))
  )
  const toolInput = (ctx.payload.tool_input ?? ctx.payload.toolInput) as
    | Record<string, any>
    | undefined
  return {
    phase,
    requestId,
    canonicalEvent: ctx.canonicalEvent,
    hookEventName: ctx.hookEventName,
    cwd: ctx.cwd,
    sessionId: typeof ctx.payload.session_id === "string" ? ctx.payload.session_id : null,
    hooks: [...new Set(requestedHooks)],
    startedAt,
    toolName: ctx.toolName,
    toolInputSummary: toolInput ? summarizeToolInput(toolInput) : undefined,
  }
}

/** Only the user can connect power. Return a normal Stop allowance before
 * incomplete-task checks, auto-continuation or message rewriting can run. */
async function allowLowBatteryStop(req: DispatchRequest, level: number): Promise<DispatchResult> {
  const stages: DispatchStageDurations = {}
  const ctx = await buildDispatchContext(req, stages)
  req.signal?.throwIfAborted()
  const response = {
    reason: `Battery at ${level}%. Stop allowed. Checks resume at ${MIN_BATTERY_PERCENT}%.`,
  }
  normalizeDispatchResponse(response, ctx)
  assertDispatchResponseMatchesWire(response, ctx.canonicalEvent, ctx.hookEventName, ctx.agentId)
  return {
    response,
    timing: { route: DISPATCH_ROUTES[ctx.canonicalEvent] ?? "blocking", stages, hookCount: 0 },
  }
}

export function executeDispatch(req: DispatchRequest): Promise<DispatchResult> {
  return withLogBuffer(async () => {
    const stopping = isStopLikeDispatchEvent(req.canonicalEvent)
    if (stopping) {
      const level = await lowBatteryLevel(req.signal, req.batteryReader)
      req.signal?.throwIfAborted()
      if (level !== null) return allowLowBatteryStop(req, level)
    }
    const result = stopping
      ? await stopBranchLookups.run(new Map(), () => performDispatch(req))
      : await performDispatch(req)
    mergeLifecycleStopAdvisory(result.response, req.lifecycleStopAdvisory)
    const settings = await readSwizSettings({ home: req.settingsHomeOverride })
    await humaniseHookContext(result.response, {
      enabled: settings.humaniseHookContext,
      signal: req.signal,
      rewrite: req.hookContextRewriter,
    })
    return result
  })
}

/** Create an AbortController merged with an optional incoming abort signal. */
function buildDispatchAbortController(signal: AbortSignal | undefined): {
  controller: AbortController
  dispose: () => void
} {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener("abort", onAbort, { once: true })
  return { controller, dispose: () => signal?.removeEventListener("abort", onAbort) }
}

/** Execute strategy with optional timeout budget and return response. */
async function executeStrategyWithTimeout(
  strategy: (typeof STRATEGY_REGISTRY)[keyof typeof STRATEGY_REGISTRY],
  params: Parameters<typeof strategy.execute>[0],
  budget: { ms: number; sec: number | undefined; abort: AbortController; event: string }
): Promise<Record<string, any>> {
  const { ms: budgetMs, sec: budgetSec, abort: dispatchAbort, event: canonicalEvent } = budget
  if (budgetMs <= 0) {
    return await strategy.execute(params)
  }

  const budgetTimer = setTimeout(() => {
    log(
      `   ⏱ DISPATCH TIMEOUT — ${canonicalEvent} exceeded budget ` +
        `(${budgetSec}s + ${DISPATCH_TIMEOUT_GRACE_MS / 1000}s grace) — aborting hooks`
    )
    dispatchAbort.abort()
  }, budgetMs)

  // Promise.race sentinel — clear in `finally` when strategy resolves first (orphaned timers otherwise).
  let sentinelTimer: ReturnType<typeof setTimeout> | undefined

  try {
    const result = await Promise.race([
      strategy.execute(params),
      new Promise<typeof DISPATCH_TIMEOUT_SENTINEL>((resolve) => {
        sentinelTimer = setTimeout(() => resolve(DISPATCH_TIMEOUT_SENTINEL), budgetMs)
      }),
    ])

    if (result === DISPATCH_TIMEOUT_SENTINEL) {
      if (!dispatchAbort.signal.aborted) dispatchAbort.abort()
      return {
        error: `dispatch timeout: ${canonicalEvent} exceeded ${budgetSec}s budget`,
      }
    }

    return result
  } finally {
    clearTimeout(budgetTimer)
    if (sentinelTimer) clearTimeout(sentinelTimer)
  }
}

/** Build hook log entries from executions and dispatch summary. */
function buildDispatchLogEntries(
  executions: HookExecution[],
  ctx: DispatchContext,
  dispatchDurationMs: number
): HookLogEntry[] {
  const sessionId = typeof ctx.payload.session_id === "string" ? ctx.payload.session_id : undefined
  const dispatchId = ensureDispatchId(ctx.payload)
  const toolUseId = dispatchToolUseId(ctx.payload)
  const payloadBytes = new TextEncoder().encode(JSON.stringify(ctx.payload)).byteLength

  const logEntries: HookLogEntry[] = executions.map((exec) => ({
    ts: new Date(exec.startTime).toISOString(),
    event: ctx.canonicalEvent,
    hookEventName: ctx.hookEventName,
    hook: exec.file,
    status: exec.status,
    skipReason: exec.skipReason,
    durationMs: exec.durationMs,
    exitCode: exec.exitCode,
    matcher: exec.matcher,
    sessionId,
    cwd: ctx.cwd,
    toolName: ctx.toolName,
    dispatchId,
    toolUseId,
    payloadBytes,
    stdoutSnippet: exec.stdoutSnippet || undefined,
    stderrSnippet: exec.stderrSnippet || undefined,
  }))

  const ranCount = executions.filter((h) => h.status !== "skipped").length
  logEntries.push({
    ts: new Date().toISOString(),
    event: ctx.canonicalEvent,
    hookEventName: ctx.hookEventName,
    hook: "dispatch",
    status: ranCount === 0 ? "no-hooks" : "ok",
    durationMs: dispatchDurationMs,
    exitCode: null,
    kind: "dispatch",
    hookCount: ranCount,
    sessionId,
    cwd: ctx.cwd,
    toolName: ctx.toolName,
    dispatchId,
    toolUseId,
    payloadBytes,
  })

  return logEntries
}

async function injectEffectiveSettings(
  ctx: DispatchContext,
  projectSettings: ProjectSwizSettings | null
): Promise<void> {
  const [globalSettings, stateData] = await Promise.all([
    readSwizSettings(ctx.settingsHomeOverride ? { home: ctx.settingsHomeOverride } : undefined),
    readStateData(ctx.cwd),
  ])
  const sessionId = typeof ctx.payload.session_id === "string" ? ctx.payload.session_id : undefined
  const effectiveSettings = getEffectiveSwizSettings(globalSettings, sessionId, projectSettings)
  const enrichedCtx = ctx as { payload: EnrichedDispatchPayload }
  enrichedCtx.payload._effectiveSettings = effectiveSettings
  enrichedCtx.payload._projectState = stateData?.state ?? null
  enrichedCtx.payload._projectStateTransition = stateData?.stateHistory.at(-1) ?? null
}

async function applyStopContinuationPolicy(
  ctx: DispatchContext,
  groups: HookGroup[],
  idleSecondsProvider?: IdleSecondsProvider
): Promise<HookGroup[]> {
  if (!isStopLikeDispatchEvent(ctx.canonicalEvent)) return groups
  const effective = (ctx.payload as EnrichedDispatchPayload)._effectiveSettings!
  const mode = await resolveSessionStopMode(effective, ctx.payload, idleSecondsProvider)
  // Always replace inbound state: each stop gets a fresh device activity decision.
  ctx.payload._stopContinuationMode = mode
  if (mode === "all") return groups
  // stop-non-default-branch stays so a merged-PR or no-open-PR branch is always
  // blocked; the hook limits itself to those checks outside "all" mode.
  const allowed = new Set(["stop-git-status.ts", "stop-non-default-branch.ts"])
  if (mode === "delivery") allowed.add("stop-ship-checklist.ts")
  const retained = groups
    .map((group) => ({
      ...group,
      hooks: group.hooks.filter((hook) => allowed.has(hookIdentifier(hook))),
    }))
    .filter((group) => group.hooks.length > 0)
  log(`   ⏭ stop continuation: ${mode}, retaining ${countHooks(retained)} hook(s)`)
  return retained
}

async function prepareDispatchGroups(
  ctx: DispatchContext,
  capability: RepositoryCapability,
  stageDurations: DispatchStageDurations,
  manifestProvider?: (cwd: string) => Promise<HookGroup[]>,
  replay: NonNullable<DispatchRequest["replayPendingMutations"]> = tryReplayPendingMutations
) {
  const tReplay = performance.now()
  if (ctx.daemonContext) await replay(ctx.cwd, capability)
  const replayMs = performance.now() - tReplay
  addDispatchStageDuration(stageDurations, "replay", replayMs)
  log(`   ⏱ replay: ${Math.round(replayMs)}ms`)

  const tManifest = performance.now()
  const result = await resolveFilteredGroups(ctx, manifestProvider)
  const manifestMs = performance.now() - tManifest
  addDispatchStageDuration(stageDurations, "manifest", manifestMs)
  log(`   ⏱ manifest+filter: ${Math.round(manifestMs)}ms`)
  return result
}

/** Fallback uses RFC 4122 UUID v4 when the agent omits `request_id`. */
export function resolveLifecycleRequestId(payload: Record<string, any>): string {
  return ensureDispatchId(payload)
}

function assertDispatchResponseMatchesWire(
  response: Record<string, any>,
  canonicalEvent: string,
  hookEventName: string,
  agentId?: string | null
): void {
  parseValidatedAgentDispatchWireJson(response, canonicalEvent, hookEventName, agentId)
}

/**
 * MCP tool names follow the convention `mcp__<server>__<tool>`. When the
 * `ignoreMcpTools` setting is enabled (default), ordinary calls skip the
 * manifest after the issue scope check. Banned browser tools still dispatch.
 * Only preToolUse is short-circuited here; postToolUse dispatches so hooks
 * flagged `sideEffect` still run (advisory ones are dropped in blockingStrategy).
 */
async function shouldSkipMcpToolDispatch(ctx: DispatchContext): Promise<boolean> {
  if (!ctx.toolName?.startsWith("mcp__")) return false
  if (ctx.canonicalEvent === "preToolUse" && isBannedBrowserTool(ctx.toolName)) return false
  if (TOOL_NAME_OPTIONAL_EVENTS.has(ctx.canonicalEvent)) return false
  // PostToolUse still dispatches so stateful hooks run; the blocking strategy
  // drops the advisory ones for ignored MCP tools (#994).
  if (ctx.canonicalEvent === "postToolUse") return false
  const settings = await readSwizSettings(
    ctx.settingsHomeOverride ? { home: ctx.settingsHomeOverride } : undefined
  )
  return settings.ignoreMcpTools !== false
}

/** Events that form the push/commit safety floor — never relaxed for subagents. */
const SUBAGENT_FLOOR_EVENTS = GIT_HOOK_EVENTS

async function shouldSkipSubagentDispatch(ctx: DispatchContext): Promise<boolean> {
  if (ctx.canonicalEvent === "preSkillShellCommand") return false
  if (ctx.canonicalEvent === "preToolUse" && isBannedBrowserTool(ctx.toolName ?? "")) return false
  if (SUBAGENT_FLOOR_EVENTS.has(ctx.canonicalEvent)) return false
  if (!isSubagentSession(ctx.payload)) return false
  const settings = await readSwizSettings(
    ctx.settingsHomeOverride ? { home: ctx.settingsHomeOverride } : undefined
  )
  return settings.relaxSubagentHooks !== false // default ON
}

function preToolUseBlockerSkipLabel(ctx: DispatchContext): string | null {
  if (ctx.canonicalEvent !== "preToolUse") return null
  if (isSkillMdOnlyFileEditPayload(ctx.toolName, ctx.payload)) return "SKILL.md file edit"
  if (isMarkdownOnlyFileReadPayload(ctx.toolName, ctx.payload)) return "markdown file read"
  return null
}

/** Where no repository hooks run, preserve the task-only Stop check. Otherwise
 * stop-incomplete-tasks runs alongside the other findings and competes on priority. */
async function skippedStopTasks(ctx: DispatchContext) {
  const { payload, cwd } = ctx
  if (ctx.repositoryCapability.isRepo && ctx.canonicalEvent === "stop") return {}
  const sessionId = payload.session_id
  const home = ctx.settingsHomeOverride ?? getHomeDirOrNull()
  if (!home || !sessionId || !shouldEnforceIncompleteTasksForHookPayload(payload)) return {}
  const settings = await getEffectiveSwizSettingsForToolHook({
    cwd,
    session_id: sessionId,
    payload: {},
  })
  if (settings.autoContinue === false) return {}
  const block = await checkIncompleteTasks(sessionId, home, {
    cwd,
    taskListAvailable: agentHasTaskListToolForHookPayload(payload),
    taskListToolName: taskToolNameForHookPayload(payload, "TaskList"),
    taskUpdateToolName: taskToolNameForHookPayload(payload, "TaskUpdate"),
  })
  return block ? taskStopResponse(ctx, block) : {}
}

/** This block does not pass through the Stop strategy, so apply filed reports here as well. */
async function taskStopResponse(ctx: DispatchContext, block: HookOutput): Promise<HookOutput> {
  const hook = "stop-incomplete-tasks"
  const reports = await readStopReports(ctx.payload, ctx.agentId, [hook])
  const reason = renderStopFinding(hook, block.reason ?? "")
  if (reports?.size) return { systemMessage: reportedStopMessage(reports, reason) }
  if (!reports) return { ...block, reason }
  const repeated = await repeatedStopHooks(ctx.payload, [hook])
  return { ...block, reason: offerStopReport(reason, hook, repeated.has(hook)) }
}

async function buildSkipResponse(ctx: DispatchContext): Promise<Record<string, any>> {
  if (!isStopLikeDispatchEvent(ctx.canonicalEvent)) return {}
  const response = await skippedStopTasks(ctx)
  normalizeStopDispatchResponseInPlace(response, ctx.hookEventName)
  coerceDispatchAgentEnvelopeInPlace(response, ctx.canonicalEvent, ctx.hookEventName, ctx.agentId)
  return response
}

async function checkEarlyDispatchSkips(ctx: DispatchContext): Promise<Record<string, any> | null> {
  if (!ctx.repositoryCapability.isRepo && ctx.canonicalEvent !== "preSkillShellCommand") {
    log(`   ⏭ no .git in cwd, skipping dispatch`)
    return buildSkipResponse(ctx)
  }

  if (ctx.canonicalEvent === "preToolUse" && ctx.toolName) {
    const denial = await checkIssueScope(
      ctx.toolName,
      ctx.payload,
      ctx.repositoryCapability.repoSlug
    )
    if (denial) {
      normalizeDispatchResponse(denial, ctx)
      return denial
    }
  }

  if (await shouldSkipMcpToolDispatch(ctx)) {
    log(`   ⏭ ignoreMcpTools enabled, skipping dispatch for ${ctx.toolName}`)
    return buildSkipResponse(ctx)
  }

  if (await shouldSkipSubagentDispatch(ctx)) {
    log(
      `   ⏭ subagent session (agent_type=${ctx.payload.agent_type ?? ctx.payload.agent_id}), relaxing hooks`
    )
    return buildSkipResponse(ctx)
  }

  const preToolUseSkipLabel = preToolUseBlockerSkipLabel(ctx)
  if (preToolUseSkipLabel) {
    log(`   ⏭ ${preToolUseSkipLabel}, skipping preToolUse blockers`)
    return buildSkipResponse(ctx)
  }

  return null
}

async function recordDispatchLogs(
  executions: HookExecution[],
  ctx: DispatchContext,
  dispatchStart: number
): Promise<void> {
  if (executions.length === 0) return
  const dispatchDurationMs = Math.round(performance.now() - dispatchStart)
  const logEntries = buildDispatchLogEntries(executions, ctx, dispatchDurationMs)
  if (ctx.daemonContext) {
    void appendHookLogs(logEntries)
    return
  }
  // The local CLI exits explicitly after writing its response. Finish the append
  // before that exit, but spend at most one retry on a contended log lock.
  await appendHookLogs(logEntries, 250)
}

function normalizeDispatchResponse(response: Record<string, any>, ctx: DispatchContext): void {
  const hasDispatchError = typeof response.error === "string" && response.error.length > 0
  if (hasDispatchError) return

  if (isStopLikeDispatchEvent(ctx.canonicalEvent)) {
    normalizeStopDispatchResponseInPlace(response, ctx.hookEventName)
  }
  coerceDispatchAgentEnvelopeInPlace(response, ctx.canonicalEvent, ctx.hookEventName, ctx.agentId)
}

async function executeDispatchStrategy(
  ctx: DispatchContext,
  filteredGroups: HookGroup[],
  enrichedPayloadStr: string,
  stageDurations: DispatchStageDurations,
  opts: { daemonContext?: boolean; signal?: AbortSignal } = {}
): Promise<Record<string, any>> {
  const strategyName = DISPATCH_ROUTES[ctx.canonicalEvent] ?? "blocking"
  const strategy = STRATEGY_REGISTRY[strategyName]
  const budgetSec = DISPATCH_TIMEOUTS[ctx.canonicalEvent]
  const budgetMs = budgetSec ? budgetSec * 1000 + DISPATCH_TIMEOUT_GRACE_MS : 0
  const dispatchAbort = buildDispatchAbortController(opts.signal)

  try {
    return await executeStrategyWithTimeout(
      strategy,
      {
        filteredGroups,
        enrichedPayloadStr,
        canonicalEvent: ctx.canonicalEvent,
        hookEventName: ctx.hookEventName,
        daemonContext: opts.daemonContext,
        cwd: ctx.cwd,
        agentId: ctx.agentId,
        signal: dispatchAbort.controller.signal,
        recordStageDuration: (stage, durationMs) =>
          addDispatchStageDuration(stageDurations, stage, durationMs),
      },
      { ms: budgetMs, sec: budgetSec, abort: dispatchAbort.controller, event: ctx.canonicalEvent }
    )
  } finally {
    dispatchAbort.dispose()
  }
}

async function prepareAndFilterDispatchGroups(
  ctx: DispatchContext,
  repositoryCapability: RepositoryCapability,
  stageDurations: DispatchStageDurations,
  req: DispatchRequest
): Promise<HookGroup[] | null> {
  const { filteredGroups, projectSettings } = await prepareDispatchGroups(
    ctx,
    repositoryCapability,
    stageDurations,
    req.manifestProvider,
    req.replayPendingMutations
  )
  await injectEffectiveSettings(ctx, projectSettings ?? null)
  if (filteredGroups.length === 0) return null

  const retained = await applyStopContinuationPolicy(ctx, filteredGroups, req.idleSecondsProvider)
  return retained.length > 0 ? retained : null
}

async function buildFilteredSkipResponse(ctx: DispatchContext): Promise<Record<string, any>> {
  const response = await buildSkipResponse(ctx)
  injectProjectStateProvenance(response, ctx.canonicalEvent, JSON.stringify(ctx.payload))
  return response
}

async function decorateSkippedDeadline(
  response: Record<string, any>,
  ctx: DispatchContext
): Promise<void> {
  const injected = await injectDeadlineContext(
    response,
    ctx.canonicalEvent,
    ctx.hookEventName,
    ctx.payload
  )
  if (!injected && !response.systemMessage) return
  if (!["preToolUse", "postToolUse", "postToolUseFailure"].includes(ctx.canonicalEvent)) return
  coerceDispatchAgentEnvelopeInPlace(response, ctx.canonicalEvent, ctx.hookEventName, ctx.agentId)
}

function hasActionableMcpResponse(response: Record<string, any>): boolean {
  return (
    isDeny(response) ||
    response.hookSpecificOutput?.permissionDecision === "ask" ||
    Boolean(response.error) ||
    response.ok === false ||
    response.isError === true
  )
}

/** Keep MCP side effects and actionable responses without emitting advisory context. */
function suppressMcpToolContext(response: Record<string, any>, ctx: DispatchContext): void {
  if (!ctx.toolName?.startsWith("mcp__")) return
  if (!["preToolUse", "postToolUse", "postToolUseFailure"].includes(ctx.canonicalEvent)) return
  if (hasActionableMcpResponse(response)) return

  for (const key of ["systemMessage", "reason", "stopReason", "additionalContext"]) {
    unset(response, key)
  }
  const specific = response.hookSpecificOutput
  if (!specific) return
  unset(specific, "additionalContext")
  unset(specific, "permissionDecisionReason")
  if (Object.keys(specific).every((key) => key === "hookEventName")) {
    unset(response, "hookSpecificOutput")
  }
}

async function performDispatch(req: DispatchRequest): Promise<DispatchResult> {
  const signal = req.signal ?? new AbortController().signal
  const notifyLifecycle = req.onDispatchLifecycle ?? (() => {})
  signal.throwIfAborted()
  const t0 = performance.now()
  const stageDurations: DispatchStageDurations = {}
  const ctx = await buildDispatchContext(req, stageDurations)
  signal.throwIfAborted()
  const repositoryCapability = ctx.repositoryCapability
  const route = DISPATCH_ROUTES[ctx.canonicalEvent] ?? "blocking"
  const result = (response: Record<string, any>, hookCount = 0): DispatchResult => {
    suppressMcpToolContext(response, ctx)
    assertDispatchResponseMatchesWire(response, ctx.canonicalEvent, ctx.hookEventName, ctx.agentId)
    return { response, timing: { route, stages: stageDurations, hookCount } }
  }

  // Never trust agent-provided capability fields. This assignment overwrites
  // inbound data with a value resolved inside Swiz before any hook can read it.
  const enrichedPayload = ctx.payload as EnrichedDispatchPayload
  enrichedPayload._repositoryCapability = repositoryCapability

  const earlySkip = await checkEarlyDispatchSkips(ctx)
  signal.throwIfAborted()
  if (earlySkip) {
    await decorateSkippedDeadline(earlySkip, ctx)
    return result(earlySkip)
  }

  const filteredGroups = await prepareAndFilterDispatchGroups(
    ctx,
    repositoryCapability,
    stageDurations,
    req
  )
  signal.throwIfAborted()
  if (!filteredGroups) {
    const response = await buildFilteredSkipResponse(ctx)
    await decorateSkippedDeadline(response, ctx)
    return result(response)
  }

  const lifecycleRequestId = resolveLifecycleRequestId(ctx.payload)
  const lifecycleStartedAt = Date.now()

  let enrichment: EnrichedPayloadResult | undefined
  let restoreEnv = () => {}
  try {
    notifyLifecycle(
      buildLifecycleEvent("start", ctx, filteredGroups, lifecycleRequestId, lifecycleStartedAt)
    )

    const tEnrich = performance.now()
    enrichment = await enrichPayloadForHooks({
      payload: ctx.payload,
      signal,
      summaryProvider: req.transcriptSummaryProvider,
      currentSessionToolUsageProvider: req.currentSessionToolUsageProvider,
      lastUserMessageAtProvider: req.lastUserMessageAtProvider,
      disableTranscriptSummaryFallback: req.disableTranscriptSummaryFallback,
    })
    signal.throwIfAborted()
    const enrichedPayloadStr = enrichment.payloadStr
    const enrichmentMs = performance.now() - tEnrich
    addDispatchStageDuration(stageDurations, "enrichment", enrichmentMs)
    log(`   ⏱ enrich: ${Math.round(enrichmentMs)}ms`)

    // Apply the caller's environment to process.env for in-process hooks.
    // The daemon's own launchd environment lacks agent-identifying vars
    // (CLAUDECODE, etc.), so without this, detectCurrentAgent() and
    // createDefaultTaskStore() resolve incorrectly in the daemon process.
    //
    // In daemon mode, skip the global mutation: overlapping /dispatch requests
    // from different agents would race on shared process.env. Inline hooks must
    // use detectCurrentAgentFromHookPayload(input) / payload._env instead.
    restoreEnv = req.daemonContext ? () => {} : applyDispatchEnv(enrichedPayloadStr)
    const dispatchStart = performance.now()

    const response = await executeDispatchStrategy(
      ctx,
      filteredGroups,
      enrichedPayloadStr,
      stageDurations,
      { daemonContext: req.daemonContext, signal: req.signal }
    )

    const executions = (response.hookExecutions ?? []) as HookExecution[]
    await recordDispatchLogs(executions, ctx, dispatchStart)
    normalizeDispatchResponse(response, ctx)

    log(
      `   ⏱ total: ${Math.round(performance.now() - t0)}ms (hooks: ${Math.round(performance.now() - dispatchStart)}ms)`
    )
    return result(response, countHooks(filteredGroups))
  } finally {
    restoreEnv()
    if (enrichment?.transcriptSessionLinesKey) {
      releaseDispatchSessionLines(enrichment.transcriptSessionLinesKey)
    }
    notifyLifecycle(
      buildLifecycleEvent("end", ctx, filteredGroups, lifecycleRequestId, lifecycleStartedAt)
    )
  }
}
