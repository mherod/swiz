/**
 * Auto-steer scheduling and terminal control helpers.
 * Manages steering messages sent to the terminal via AppleScript.
 *
 * Extracted from hook-utils.ts (issue #422).
 */

import { readFileSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { z } from "zod"
import { detectCurrentAgentFromEnv, detectCurrentAgentFromHookPayload } from "../agent-paths.ts"
import { type AutoSteerTrigger, CHANNEL_DELIVERABLE_TRIGGER_SET } from "../auto-steer-store.ts"
import { projectKeyFromCwd } from "../project-key.ts"
import { isWithinUserMessageGrace } from "../tasks/task-governance-grace.ts"
import {
  SWIZ_MCP_CHANNEL_HEARTBEAT_FRESH_MS,
  swizMcpChannelHeartbeatPath,
  swizMcpChannelNotifyPath,
  swizMcpChannelStatusPath,
} from "../temp-paths.ts"
import { isAutoSteerDeferredForForegroundAppName } from "./auto-steer-foreground.ts"
import type { PaneDelivery } from "./iterm-pane.ts"
import { type DispatchTerminal, itermPaneId } from "./terminal-detection.ts"

type HumaniseModule = typeof import("./humanise.ts")

let loadedHumaniseModule: HumaniseModule | null = null

async function loadHumaniseModule(): Promise<HumaniseModule> {
  if (loadedHumaniseModule) return loadedHumaniseModule
  loadedHumaniseModule = await import("./humanise.ts")
  return loadedHumaniseModule
}

/**
 * Touch the MCP channel notify sentinel so the `swiz mcp` drain loop wakes
 * up immediately instead of waiting for its poll interval. Advisory — failure
 * to touch the file is swallowed because the drain loop still polls as a
 * safety fallback.
 */
function touchMcpChannelNotify(cwd?: string): void {
  const path = swizMcpChannelNotifyPath(projectKeyFromCwd(cwd ?? process.cwd()))
  const now = new Date()
  try {
    utimesSync(path, now, now)
  } catch {
    try {
      writeFileSync(path, "")
    } catch {
      // swallow — notify is advisory
    }
  }
}

export type McpChannelWatcherState = "starting" | "active" | "error" | "unavailable" | "closed"

export interface McpChannelStatusSnapshot {
  projectKey: string
  cwd: string
  pid: number
  serverName: string
  serverVersion: string
  connected: boolean
  watcherState: McpChannelWatcherState
  startedAt: number
  updatedAt: number
  lastDrainStartedAt?: number
  lastDrainCompletedAt?: number
  lastDrainError?: string
  deliveredCount: number
}

const mcpChannelStatusSchema = z.object({
  projectKey: z.string(),
  cwd: z.string(),
  pid: z.number(),
  serverName: z.string(),
  serverVersion: z.string(),
  connected: z.boolean(),
  watcherState: z.enum(["starting", "active", "error", "unavailable", "closed"]),
  startedAt: z.number(),
  updatedAt: z.number(),
  lastDrainStartedAt: z.number().optional(),
  lastDrainCompletedAt: z.number().optional(),
  lastDrainError: z.string().optional(),
  deliveredCount: z.number(),
})

export type McpChannelAvailabilityReason =
  | "available"
  | "cwd-missing"
  | "heartbeat-missing"
  | "heartbeat-stale"
  | "status-missing"
  | "status-invalid"
  | "status-stale"
  | "server-disconnected"

export interface McpChannelAvailability {
  available: boolean
  reason: McpChannelAvailabilityReason
  projectKey?: string
  heartbeatAgeMs?: number
  statusAgeMs?: number
  status?: McpChannelStatusSnapshot
}

function ageMs(path: string, now: number): number | null {
  try {
    return Math.max(0, now - statSync(path).mtimeMs)
  } catch {
    return null
  }
}

function parseMcpChannelStatus(raw: string): McpChannelStatusSnapshot | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  const parsed = mcpChannelStatusSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function getMcpChannelAvailability(
  cwd: string | undefined,
  now: number = Date.now()
): McpChannelAvailability {
  if (!cwd) return { available: false, reason: "cwd-missing" }
  const projectKey = projectKeyFromCwd(cwd)
  const heartbeatAgeMs = ageMs(swizMcpChannelHeartbeatPath(projectKey), now)
  if (heartbeatAgeMs === null) {
    return { available: false, reason: "heartbeat-missing", projectKey }
  }
  if (heartbeatAgeMs > SWIZ_MCP_CHANNEL_HEARTBEAT_FRESH_MS) {
    return { available: false, reason: "heartbeat-stale", projectKey, heartbeatAgeMs }
  }

  const statusPath = swizMcpChannelStatusPath(projectKey)
  const statusAgeMs = ageMs(statusPath, now)
  if (statusAgeMs === null) {
    return { available: false, reason: "status-missing", projectKey, heartbeatAgeMs }
  }
  if (statusAgeMs > SWIZ_MCP_CHANNEL_HEARTBEAT_FRESH_MS) {
    return {
      available: false,
      reason: "status-stale",
      projectKey,
      heartbeatAgeMs,
      statusAgeMs,
    }
  }

  const status = parseMcpChannelStatus(readFileSync(statusPath, "utf8"))
  if (!status) {
    return { available: false, reason: "status-invalid", projectKey, heartbeatAgeMs, statusAgeMs }
  }
  if (!status.connected) {
    return {
      available: false,
      reason: "server-disconnected",
      projectKey,
      heartbeatAgeMs,
      statusAgeMs,
      status,
    }
  }

  return {
    available: true,
    reason: "available",
    projectKey,
    heartbeatAgeMs,
    statusAgeMs,
    status,
  }
}

export function isMcpChannelLiveForCwd(cwd: string): boolean {
  return getMcpChannelAvailability(cwd).available
}

export interface AutoSteerRequest {
  /** Queue row id — pass to `AutoSteerStore.requeue()` if the send fails. */
  id: number
  message: string
  dedupKey?: string | null
  timestamp: number
  trigger?: AutoSteerTrigger
}

/** Budget for provider generation before falling back to the local rewrite. */
const HUMANISE_TIMEOUT_MS = 15_000

const MECHANICAL_AUTO_STEER_LINE_RE =
  /^(?:[-*_]{3,}|action required:?.*|stop is blocked by .*|resolve them in the order shown\.?|git status|ship checklist|repository|incomplete tasks|you must act on this now\.?|do not try to stop again.*|this hook will block every stop attempt.*|if you believe this is a false positive.*|task files?:\s.*)$/i

const LEADING_MARKER_RE = /^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+|[a-z][.)]\s+|\[[ x]\]\s+)/i

function stripMechanicalAutoSteerLine(line: string): string {
  let text = line.normalize("NFKC").trim()
  if (!text) return ""
  text = text.replace(LEADING_MARKER_RE, "").trim()
  if (!text || MECHANICAL_AUTO_STEER_LINE_RE.test(text)) return ""
  return text.replace(/\s+/g, " ")
}

function fallbackHumaniseAutoSteerMessage(
  message: string,
  fallbackHumaniseText: HumaniseModule["fallbackHumaniseText"]
): string {
  return fallbackHumaniseText(message, {
    stripLine: stripMechanicalAutoSteerLine,
  })
}

/**
 * Rewrite a steering message into a humanised, single paragraph via the AI provider layer.
 *
 * Prefers Claude with shared provider fallbacks and AI_PROVIDER overrides.
 * The complete fallback chain shares the {@link HUMANISE_TIMEOUT_MS} budget.
 *
 * If providers are unavailable, error, echo the raw note, or exceed the
 * timeout, a deterministic local rewrite is used so raw mechanical dumps are
 * not delivered when humanisation is enabled.
 */
export async function humaniseAutoSteerMessage(
  message: string,
  options?: { timeoutMs?: number }
): Promise<string> {
  const humanise = await loadHumaniseModule()
  return humanise.humaniseText(message, {
    preferredProvider: "claude",
    systemPrompt: humanise.DEFAULT_HUMANISE_SYSTEM_PROMPT,
    timeoutMs: options?.timeoutMs ?? HUMANISE_TIMEOUT_MS,
    fallback: (text) => fallbackHumaniseAutoSteerMessage(text, humanise.fallbackHumaniseText),
    stripLine: stripMechanicalAutoSteerLine,
  })
}

export function clearAutoSteerHumanisationCache(): void {
  loadedHumaniseModule?.clearHumaniseCache()
}

const AUTOSTEER_SUPPORTED_TERMINALS = new Set(["iterm2", "apple-terminal"])

type AutoSteerTerminalKind = "iterm2" | "apple-terminal"

type CreateScript = typeof import("applescript-node").createScript

type RunScript = typeof import("applescript-node").runScript

/** Maps canonical terminal IDs to their macOS application names for AppleScript. */
const TERMINAL_APP_NAME: Record<AutoSteerTerminalKind, string> = {
  iterm2: "iTerm",
  "apple-terminal": "Terminal",
}

/** Escape a message for safe embedding in an AppleScript string literal. */
function escapeForAppleScript(message: string): string {
  return message.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")
}

/** Sanitize a session ID, returning null if empty. Eliminates repeated import + check. */
async function sanitizeSessionOrReturnNull(sessionId: string): Promise<string | null> {
  const { sanitizeSessionId } = await import("../session-id.ts")
  return sanitizeSessionId(sessionId)
}

/** Build an AppleScript that returns the frontmost application name. */
function getFrontmostAppNameScript(createScript: CreateScript) {
  return createScript()
    .tell("System Events")
    .raw("return name of first application process whose frontmost is true")
    .end()
}

/** Retrieve the frontmost application name via AppleScript. */
async function getFrontmostAppName(
  createScript: CreateScript,
  runScript: RunScript
): Promise<string> {
  const script = getFrontmostAppNameScript(createScript)
  const result = await runScript(script)
  const out = result.output
  return typeof out === "string" ? out.trim() : ""
}

async function runAutoSteerTerminalScripts(
  kind: AutoSteerTerminalKind,
  escaped: string,
  createScript: CreateScript,
  runScript: RunScript
): Promise<void> {
  if (kind === "iterm2") {
    const script = createScript()
      .tell("iTerm")
      .tellTarget("current session of current window")
      .raw(`write text "${escaped}" newline no`)
      .raw(`write text ""`)
      .delay(0.1)
      .raw(`write text ""`)
      .end()
      .end()
    await runScript(script)
    return
  }

  const typeScript = createScript()
    .tell("System Events")
    .tellTarget('process "Terminal"')
    .keystroke(escaped)
    .raw(`keystroke return`)
    .delay(0.1)
    .raw(`keystroke return`)
    .end()
    .end()
  await runScript(typeScript)
}

interface AutoSteerEligibility {
  terminalApp: string | null
  settingsAutoSteer: boolean
}

/** Check terminal support and settings. Shared by isAutoSteerAvailable and scheduleAutoSteer. */
async function checkAutoSteerEligibility(sessionId: string): Promise<AutoSteerEligibility> {
  const { detectTerminal } = await import("./terminal-detection.ts")
  const terminal = detectTerminal()
  const settingsAutoSteer = await isAutoSteerSettingEnabled(sessionId)
  if (!AUTOSTEER_SUPPORTED_TERMINALS.has(terminal.app)) {
    return { terminalApp: null, settingsAutoSteer }
  }
  return { terminalApp: terminal.app, settingsAutoSteer }
}

async function isAutoSteerSettingEnabled(sessionId: string): Promise<boolean> {
  const { getEffectiveSwizSettings, readSwizSettings } = await import("../settings.ts")
  const settings = getEffectiveSwizSettings(await readSwizSettings(), sessionId)
  return settings.autoSteer
}

async function isMcpChannelsSettingEnabled(sessionId: string): Promise<boolean> {
  const { getEffectiveSwizSettings, readSwizSettings } = await import("../settings.ts")
  const settings = getEffectiveSwizSettings(await readSwizSettings(), sessionId)
  return settings.mcpChannels
}

async function isHumaniseAutoSteerEnabled(sessionId: string): Promise<boolean> {
  const { getEffectiveSwizSettings, readSwizSettings } = await import("../settings.ts")
  const settings = getEffectiveSwizSettings(await readSwizSettings(), sessionId)
  return settings.humaniseAutoSteer
}

/**
 * Kept for compatibility with hook teardown and older tests. Humanisation is
 * now completed before enqueue, so there is no background work to drain.
 */
export async function flushAutoSteerHumanisation(): Promise<void> {
  return Promise.resolve()
}

/**
 * Render a steering message for delivery, humanising it via the AI provider when
 * `humaniseAutoSteer` is enabled.
 *
 * `graceInput` is the hook payload (carrying `_lastUserMessageAt` and/or
 * `transcript_path`). When the user sent a message within the post-user-message
 * grace window, humanisation is skipped and the raw mechanical text is returned —
 * this keeps the mechanical auto-steer voice visually distinct from the user's own
 * messages while they are actively present. Omitting `graceInput` (schedule-time
 * renders with no payload) preserves the prior always-humanise behaviour.
 */
export async function renderAutoSteerMessage(
  sessionId: string,
  message: string,
  graceInput?: Record<string, any> | null
): Promise<string> {
  if (!(await isHumaniseAutoSteerEnabled(sessionId))) return message
  if (graceInput && (await isWithinUserMessageGrace(graceInput))) return message
  return humaniseAutoSteerMessage(message)
}

export async function renderQueuedAutoSteerRequest(
  sessionId: string,
  request: Pick<AutoSteerRequest, "message" | "dedupKey">,
  graceInput?: Record<string, any> | null
): Promise<string> {
  // A stored message that differs from its dedup key was already rendered
  // (humanised) at enqueue time — deliver it as-is rather than spending
  // another AI call inside a delivery hook's timeout budget. Within the
  // user-message grace window the raw mechanical text is delivered instead,
  // keeping the auto-steer voice distinct while the user is present.
  const raw = request.dedupKey ?? request.message
  if (graceInput && (await isWithinUserMessageGrace(graceInput))) return raw
  if (request.message !== raw) return request.message
  return renderAutoSteerMessage(sessionId, raw)
}

function canUseMcpChannel(trigger: AutoSteerTrigger, cwd: string | undefined): cwd is string {
  return !!cwd && CHANNEL_DELIVERABLE_TRIGGER_SET.has(trigger) && isMcpChannelLiveForCwd(cwd)
}

export function isAppleScriptTerminalApp(app: string | null | undefined): boolean {
  return !!app && AUTOSTEER_SUPPORTED_TERMINALS.has(app)
}

/**
 * Check whether auto-steer is available (setting enabled + supported terminal).
 * Returns the detected terminal app if available, null otherwise.
 */
export async function isAutoSteerAvailable(sessionId: string): Promise<string | null> {
  const { terminalApp, settingsAutoSteer } = await checkAutoSteerEligibility(sessionId)
  if (!terminalApp || !settingsAutoSteer) return null
  return terminalApp
}

export type SendAutoSteerOptions = {
  /** If a chat app is in front or the pane refuses, re-schedule for this session's next turn. */
  requeueOnForegroundDeferSessionId?: string
  /**
   * The iTerm2 pane the agent runs in. Callers with a dispatch payload pass its
   * `_terminal.paneId`, or null when it has none: the daemon's own environment
   * could name a different pane. Left out, it comes from this process.
   */
  paneId?: string | null
  /** The agent running in that pane. Left out, it comes from this process. */
  agentId?: string | null
  /** A shorter limit for callers that hold up the agent, such as stop hooks. */
  timeoutMs?: number
}

/** Where a dispatch payload says its agent is running. */
export function autoSteerTargetFromPayload(
  payload: Record<string, any>
): Pick<SendAutoSteerOptions, "paneId" | "agentId"> {
  const terminal = payload._terminal as Partial<DispatchTerminal> | undefined
  // Without a terminal the hook is running on its own, next to the agent.
  if (!terminal) return {}
  return {
    paneId: terminal.paneId ?? null,
    agentId: detectCurrentAgentFromHookPayload(payload)?.id ?? null,
  }
}

/** Null when the pane is unknown, so that only the focused session can be reached. */
async function deliverToKnownPane(
  message: string,
  {
    paneId = itermPaneId(),
    agentId = detectCurrentAgentFromEnv()?.id,
    timeoutMs,
    requeueOnForegroundDeferSessionId: sid,
  }: SendAutoSteerOptions = {}
): Promise<PaneDelivery | null> {
  if (!paneId) return null
  const { deliverToItermPane } = await import("./iterm-pane.ts")
  const delivery = await deliverToItermPane({
    paneId,
    message,
    escapedMessage: escapeForAppleScript(message),
    agentId,
    timeoutMs,
  })
  if (delivery === "not-sent" && sid) await scheduleAutoSteer(sid, message)
  return delivery
}

let autoSteerMutex: Promise<void> = Promise.resolve()

async function withAutoSteerMutex<T>(fn: () => Promise<T>): Promise<T> {
  const previous = autoSteerMutex
  let release!: () => void
  autoSteerMutex = new Promise<void>((resolve) => {
    release = resolve
  })

  await previous
  try {
    return await fn()
  } finally {
    release()
  }
}

async function deferAutoSteerWhenChatForeground(
  originalFrontApp: string,
  message: string,
  opts?: SendAutoSteerOptions
): Promise<boolean> {
  if (!isAutoSteerDeferredForForegroundAppName(originalFrontApp)) return false
  const sid = opts?.requeueOnForegroundDeferSessionId
  if (sid) await scheduleAutoSteer(sid, message)
  return true
}

/**
 * Send a steering message directly to the terminal, and say what became of it.
 * Only `not-sent` is safe to retry: after `uncertain`, a second attempt could
 * repeat text that already reached the agent.
 */
export async function deliverAutoSteer(
  message: string,
  terminalApp?: string | null,
  opts?: SendAutoSteerOptions
): Promise<PaneDelivery> {
  return withAutoSteerMutex(async (): Promise<PaneDelivery> => {
    const detected = terminalApp ?? (await import("./terminal-detection.ts")).detectTerminal().app
    if (!AUTOSTEER_SUPPORTED_TERMINALS.has(detected)) return "not-sent"

    // Reaching a known pane leaves the user's focus alone, so the chat-app
    // deferral below does not apply to it.
    const delivery = detected === "iterm2" ? await deliverToKnownPane(message, opts) : null
    if (delivery) return delivery

    const { createScript, runScript } = await import("applescript-node")
    const escaped = escapeForAppleScript(message)
    const targetApp = TERMINAL_APP_NAME[detected as AutoSteerTerminalKind]

    const originalFrontApp = await getFrontmostAppName(createScript, runScript)
    if (await deferAutoSteerWhenChatForeground(originalFrontApp, message, opts)) return "not-sent"

    const alreadyFrontmost = originalFrontApp === targetApp

    // Always bring terminal to front before messaging
    await runScript(createScript().tell(targetApp).activate().end())

    await runAutoSteerTerminalScripts(
      detected as AutoSteerTerminalKind,
      escaped,
      createScript,
      runScript
    )

    // Restore previous front app if we activated the terminal
    if (!alreadyFrontmost && originalFrontApp) {
      await runScript(createScript().tell(originalFrontApp).raw("activate").end())
    }

    return "sent"
  }).catch((): PaneDelivery => "not-sent")
}

/**
 * Send a steering message directly to the terminal.
 * Use this for immediate sends (e.g. stop hooks) where there's no future
 * PostToolUse cycle to consume a scheduled request.
 *
 * Returns true only if the message was sent. Use `deliverAutoSteer` to decide
 * whether to retry.
 */
export async function sendAutoSteer(
  message: string,
  terminalApp?: string | null,
  opts?: SendAutoSteerOptions
): Promise<boolean> {
  return (await deliverAutoSteer(message, terminalApp, opts)) === "sent"
}

/**
 * Schedule an auto-steer input with a steering prompt message.
 * The message will be typed into the terminal on the next PostToolUse cycle,
 * giving the agent actionable context (not just "Continue").
 *
 * Returns true if the request was scheduled. AppleScript-capable terminals are
 * preferred because the MCP channel is advisory and may drop notifications.
 * The MCP channel is used only when no AppleScript transport is available.
 */
async function scheduleTerminalAutoSteer(
  safeSession: string,
  renderedMessage: string,
  resolvedTrigger: AutoSteerTrigger,
  message: string,
  terminalApp?: string | null
): Promise<boolean> {
  const { getAutoSteerStore } = await import("../auto-steer-store.ts")
  const store = getAutoSteerStore()

  if (resolvedTrigger === "asap") {
    const enqueued = store.enqueue(safeSession, renderedMessage, "asap", { dedupKey: message })
    if (!enqueued) return false
    const pending = store.consumeOne(safeSession, "asap")
    if (pending.length === 0) return false
    return await sendAutoSteer(pending[0]!.message, terminalApp, {
      requeueOnForegroundDeferSessionId: safeSession,
    })
  }

  store.enqueue(safeSession, renderedMessage, resolvedTrigger, { dedupKey: message })
  return true
}

async function scheduleMcpAutoSteer(
  safeSession: string,
  renderedMessage: string,
  resolvedTrigger: AutoSteerTrigger,
  message: string,
  cwd?: string
): Promise<boolean> {
  const { getAutoSteerStore } = await import("../auto-steer-store.ts")
  const store = getAutoSteerStore()
  const enqueued = store.enqueue(safeSession, renderedMessage, resolvedTrigger, {
    cwd,
    dedupKey: message,
  })
  if (enqueued) {
    touchMcpChannelNotify(cwd)
  }
  return true
}

/**
 * Schedule an auto-steer input with a steering prompt message.
 * The message will be typed into the terminal on the next PostToolUse cycle,
 * giving the agent actionable context (not just "Continue").
 *
 * Returns true if the request was scheduled. AppleScript-capable terminals are
 * preferred because the MCP channel is advisory and may drop notifications.
 * The MCP channel is used only when no AppleScript transport is available.
 */
export async function scheduleAutoSteer(
  sessionId: string,
  message = "Continue",
  trigger?: AutoSteerTrigger,
  cwd?: string
): Promise<boolean> {
  const safeSession = await sanitizeSessionOrReturnNull(sessionId)
  if (!safeSession) return false

  const resolvedTrigger = trigger ?? "next_turn"
  const { terminalApp, settingsAutoSteer } = await checkAutoSteerEligibility(sessionId)
  if (!settingsAutoSteer) return false

  const renderedMessage = await renderAutoSteerMessage(sessionId, message)

  if (terminalApp) {
    return await scheduleTerminalAutoSteer(
      safeSession,
      renderedMessage,
      resolvedTrigger,
      message,
      terminalApp
    )
  }

  if (!(await isMcpChannelsSettingEnabled(sessionId))) return false
  if (!canUseMcpChannel(resolvedTrigger, cwd)) return false

  return await scheduleMcpAutoSteer(safeSession, renderedMessage, resolvedTrigger, message, cwd)
}

/**
 * Schedule an auto-steer targeted at the MCP channel path.
 *
 * Unlike `scheduleAutoSteer`, this does NOT require an AppleScript-controllable
 * terminal: delivery happens through the `swiz mcp` stdio server, which drains
 * the SQLite queue by project_key (cwd) and pushes each message to the
 * connected agent as a `<channel source="swiz">` event.
 *
 * Returns true if enqueued, false if the channel is not currently live, the
 * store de-duplicated it, or the session id could not be sanitized. The
 * `autoSteer` setting is still respected, and `mcpChannels` must also be
 * enabled because channel delivery is a transport, not a bypass of policy.
 */
export async function scheduleAutoSteerViaChannel(
  sessionId: string,
  message: string,
  cwd: string,
  trigger: AutoSteerTrigger = "next_turn",
  opts?: { ttlMs?: number }
): Promise<boolean> {
  if (!(await isAutoSteerSettingEnabled(sessionId))) return false
  if (!(await isMcpChannelsSettingEnabled(sessionId))) return false
  if (!canUseMcpChannel(trigger, cwd)) return false

  const safeSession = await sanitizeSessionOrReturnNull(sessionId)
  if (!safeSession) return false

  const { getAutoSteerStore } = await import("../auto-steer-store.ts")
  const store = getAutoSteerStore()
  const renderedMessage = await renderAutoSteerMessage(sessionId, message)
  const enqueued = store.enqueue(safeSession, renderedMessage, trigger, {
    cwd,
    ttlMs: opts?.ttlMs,
    dedupKey: message,
  })
  if (enqueued) {
    touchMcpChannelNotify(cwd)
  }
  return enqueued
}

/**
 * Check whether an auto-steer request is pending for this session.
 * Atomically consumes the request — returns the steering message if pending, null otherwise.
 */
export async function consumeAutoSteerRequest(
  sessionId: string,
  trigger?: AutoSteerTrigger
): Promise<AutoSteerRequest | null> {
  const safeSession = await sanitizeSessionOrReturnNull(sessionId)
  if (!safeSession) return null

  const { getAutoSteerStore } = await import("../auto-steer-store.ts")
  const store = getAutoSteerStore()
  const requests = store.consumeOne(safeSession, trigger ?? "next_turn")
  if (requests.length === 0) return null

  const first = requests[0]!
  return {
    id: first.id,
    message: first.message,
    dedupKey: first.dedupKey,
    timestamp: first.createdAt,
  }
}
