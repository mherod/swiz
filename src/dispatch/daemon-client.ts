/** Lightweight transport shared by both CLI entry points; no manifest or engine imports. */
import { identityHookApplies } from "../github-hook-commands.ts"
import { swizDaemonCircuitPath } from "../temp-paths.ts"
import { detectDispatchTerminal } from "../utils/terminal-detection.ts"
import { callerEnv } from "./caller-env.ts"
import { mergeDependencyGuidance } from "./dependency-guidance-fast-path.ts"
import { GIT_HOOK_EVENTS } from "./git-hook-events.ts"
import { formatRecoveryOutput } from "./recovery-output.ts"
import { DISPATCH_ROUTES } from "./routes.ts"
import {
  dispatchTimeoutSeconds,
  GITHUB_IDENTITY_HOOK_TIMEOUT_SEC,
  HOOK_CONTEXT_HUMANISE_TIMEOUT_MS,
} from "./timeouts.ts"

const BACKOFF_MS = 30_000
const RECOVERY_HEALTH_TIMEOUT_MS = 500
let lastDaemonFailureAt = 0

/** Only a matching response header certifies that the daemon finished the CLI's output work. */
export const DISPATCH_OUTPUT_HEADER = "x-swiz-dispatch-output"
export const AGENT_OUTPUT_VERSION = "agent-v1"

/**
 * How long every dispatch client skips a daemon that failed to answer in time.
 * Each hook call is a fresh process, so without a shared marker every call
 * would wait out the same hang; with it, one call pays and the rest pass
 * straight through until a probe finds the daemon healthy again. Identity
 * checks can probe sooner because only the daemon can verify the command.
 */
export const DAEMON_CIRCUIT_OPEN_MS = 30_000

/**
 * Timeouts in a row, with no answer between them, before the breaker opens.
 * An open breaker lets every session's tool hooks through unchecked, so one
 * slow dispatch on a busy machine must not open it; a hung daemon produces
 * the second timeout within one client deadline.
 */
export const DAEMON_CIRCUIT_TRIP_THRESHOLD = 2

export function resetDaemonBackoff(): void {
  lastDaemonFailureAt = 0
}

function daemonInBackoff(): boolean {
  return lastDaemonFailureAt > 0 && Date.now() - lastDaemonFailureAt < BACKOFF_MS
}

export function isStopLikeEvent(canonicalEvent: string): boolean {
  return canonicalEvent === "stop" || canonicalEvent === "subagentStop"
}

/**
 * Stop and git hooks keep their checks on a transport timeout by running
 * locally: a stop decision and the commit and push floor must not be skipped
 * because the daemon was slow. Agent tool hooks are allowed instead, which
 * avoids a second execution inside the agent's own hook deadline.
 */
export function daemonDispatchPolicy(
  canonicalEvent: string,
  payload?: string | { checksIdentity: boolean }
): {
  timeoutMs: number
  timeoutFallback: "local" | "allow" | "block"
} {
  const budgetMs = dispatchTimeoutSeconds(canonicalEvent) * 1000
  if (canonicalEvent === "preSkillShellCommand") {
    return { timeoutMs: Math.max(1000, budgetMs - 3000), timeoutFallback: "block" }
  }
  const keepsChecks = isStopLikeEvent(canonicalEvent) || GIT_HOOK_EVENTS.has(canonicalEvent)
  const checksIdentity =
    typeof payload === "object"
      ? payload.checksIdentity
      : identityHookApplies(canonicalEvent, payload)
  return {
    timeoutMs: checksIdentity
      ? GITHUB_IDENTITY_HOOK_TIMEOUT_SEC * 1000 + HOOK_CONTEXT_HUMANISE_TIMEOUT_MS
      : Math.max(1000, budgetMs - 3000),
    timeoutFallback: keepsChecks ? "local" : "allow",
  }
}

export function daemonClientTimeoutMs(
  canonicalEvent: string,
  payload?: string | { checksIdentity: boolean }
): number {
  return daemonDispatchPolicy(canonicalEvent, payload).timeoutMs
}

export type DaemonDispatchResult =
  | { kind: "response"; response: Record<string, any>; agentOutput?: true }
  | { kind: "unavailable" }
  /** `skipped`: the breaker was open, so the daemon was not contacted at all. */
  | { kind: "timeout"; skipped?: boolean }

export interface DaemonDispatchOptions {
  /** CLI clients supply the normalized caller directory for timeout diagnostics. */
  cwd?: string
  timeoutMs?: number
  agentOutput?: boolean
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  /**
   * Breaker marker file. Defaults to the shared per-port marker; `null` disables
   * the breaker. An injected `fetch` is not the shared daemon, so it only uses a
   * breaker when a path is given explicitly.
   */
  circuitPath?: string | null
}

function daemonPort(): number {
  const port = Number(process.env.SWIZ_DAEMON_PORT)
  return Number.isFinite(port) && port > 0 ? port : 7943
}

function normalizeDaemonResponse(value: unknown): Record<string, any> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid daemon dispatch response")
  return value as Record<string, any>
}

/** An older daemon returns an empty pass for unknown events; require this event's contract. */
function supportsPreSkillResponse(canonicalEvent: string, response: Record<string, any>): boolean {
  if (canonicalEvent !== "preSkillShellCommand") return true
  if (response.continue === false) return true
  if (response.hookSpecificOutput?.permissionDecision === "deny") return true
  return response.hookSpecificOutput?.hookEventName === "PreSkillShellCommand"
}

// ─── Cross-process circuit breaker ─────────────────────────────────────────

function resolveCircuitPath(options: DaemonDispatchOptions, port: number): string | null {
  if (options.circuitPath !== undefined) return options.circuitPath
  if (options.fetch || process.env.SWIZ_DAEMON_CIRCUIT === "0") return null
  return swizDaemonCircuitPath(port)
}

export interface DaemonCircuitState {
  /** When the breaker opened or was last re-armed; 0 while closed. */
  openedAt: number
  /** Timeouts in a row since the daemon last answered. */
  consecutiveTimeouts: number
  /** Times the breaker has opened. */
  trips: number
  /** When it last opened. */
  lastTripAt: number
  /** Total time it has spent open, during which tool hooks ran unchecked. */
  openMsTotal: number
}

const CLOSED_CIRCUIT: DaemonCircuitState = {
  openedAt: 0,
  consecutiveTimeouts: 0,
  trips: 0,
  lastTripAt: 0,
  openMsTotal: 0,
}

function positive(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

/** Read the marker. A bare timestamp, the earlier format, is still understood. */
export async function readDaemonCircuitState(path: string): Promise<DaemonCircuitState> {
  try {
    const raw: unknown = JSON.parse(await Bun.file(path).text())
    if (typeof raw === "number") return { ...CLOSED_CIRCUIT, openedAt: positive(raw) }
    const record = (raw ?? {}) as Record<string, unknown>
    return {
      openedAt: positive(record.openedAt),
      consecutiveTimeouts: positive(record.consecutiveTimeouts),
      trips: positive(record.trips),
      lastTripAt: positive(record.lastTripAt),
      openMsTotal: positive(record.openMsTotal),
    }
  } catch {
    // No marker: the breaker has never tripped.
    return { ...CLOSED_CIRCUIT }
  }
}

/** Breaker state for the daemon this process would dispatch to. */
export async function readSharedDaemonCircuitState(): Promise<DaemonCircuitState> {
  return await readDaemonCircuitState(swizDaemonCircuitPath(daemonPort()))
}

async function writeCircuit(path: string, state: DaemonCircuitState): Promise<void> {
  try {
    await Bun.write(path, JSON.stringify(state))
  } catch {
    // The breaker is an optimisation; without it every dispatch simply probes.
  }
}

type CircuitMode = "closed" | "open" | "probing"

interface CircuitEntry {
  mode: CircuitMode
}

/**
 * `open`: skip the daemon. `probing`: the window elapsed and this dispatch is
 * the one that tests the daemon; the marker is re-armed first so concurrent
 * dispatches keep skipping instead of all probing a daemon that is still hung.
 */
async function enterCircuit(path: string): Promise<CircuitEntry> {
  const now = Date.now()
  const state = await readDaemonCircuitState(path)
  // A marker from the future (clock change) must not hold the breaker open.
  if (state.openedAt === 0 || state.openedAt > now) {
    return { mode: "closed" }
  }
  if (now - state.openedAt < DAEMON_CIRCUIT_OPEN_MS) return { mode: "open" }
  await writeCircuit(path, { ...state, openedAt: now })
  return { mode: "probing" }
}

function afterTimeout(state: DaemonCircuitState, mode: CircuitMode): DaemonCircuitState {
  const now = Date.now()
  const consecutiveTimeouts = state.consecutiveTimeouts + 1
  // A failed probe keeps the breaker open for another whole window.
  if (mode === "probing") return { ...state, openedAt: now, consecutiveTimeouts }
  const alreadyOpen = state.openedAt > 0 && state.openedAt <= now
  if (alreadyOpen || consecutiveTimeouts < DAEMON_CIRCUIT_TRIP_THRESHOLD) {
    return { ...state, consecutiveTimeouts }
  }
  return { ...state, openedAt: now, consecutiveTimeouts, trips: state.trips + 1, lastTripAt: now }
}

function afterAnswer(state: DaemonCircuitState): DaemonCircuitState {
  const wasOpen = state.openedAt > 0 && state.lastTripAt > 0
  const openMs = wasOpen ? Math.max(0, Date.now() - state.lastTripAt) : 0
  return {
    ...state,
    openedAt: 0,
    consecutiveTimeouts: 0,
    openMsTotal: state.openMsTotal + openMs,
  }
}

async function settleCircuit(
  path: string,
  entry: CircuitEntry,
  kind: DaemonDispatchResult["kind"]
): Promise<void> {
  // Another client may time out while this request is in flight. A healthy answer
  // must clear that newer state too, rather than trusting the entry-time snapshot.
  const state = await readDaemonCircuitState(path)
  if (kind !== "timeout" && state.consecutiveTimeouts === 0 && state.openedAt === 0) return
  await writeCircuit(
    path,
    kind === "timeout" ? afterTimeout(state, entry.mode) : afterAnswer(state)
  )
}

async function requestDaemonDispatch(
  canonicalEvent: string,
  hookEventName: string,
  payloadStr: string,
  transport: DispatchTransport
): Promise<DaemonDispatchResult> {
  const { origin, send, deadline } = transport
  try {
    deadline.throwIfAborted()
    const response = await send(
      `${origin}/dispatch?event=${encodeURIComponent(canonicalEvent)}&hookEventName=${encodeURIComponent(hookEventName)}`,
      {
        method: "POST",
        body: payloadStr,
        headers: {
          "Content-Type": "application/json",
          ...(transport.agentOutput && { [DISPATCH_OUTPUT_HEADER]: AGENT_OUTPUT_VERSION }),
        },
        signal: deadline,
      }
    )
    if (!response.ok) {
      lastDaemonFailureAt = Date.now()
      return { kind: response.status === 504 ? "timeout" : "unavailable" }
    }
    // Keep the deadline active while reading the response body as well as its headers.
    const value: unknown = await response.json()
    const parsed = normalizeDaemonResponse(value)
    if (!supportsPreSkillResponse(canonicalEvent, parsed)) return { kind: "unavailable" }
    if (
      transport.agentOutput &&
      response.headers.get(DISPATCH_OUTPUT_HEADER) === AGENT_OUTPUT_VERSION
    )
      return { kind: "response", response: parsed, agentOutput: true }
    return {
      kind: "response",
      response: parsed,
    }
  } catch {
    lastDaemonFailureAt = Date.now()
    return { kind: deadline.aborted ? "timeout" : "unavailable" }
  }
}

/** A health response permits one dispatch attempt; only that dispatch can verify identity. */
async function probeDaemonHealth({ origin, send, deadline }: DispatchTransport): Promise<boolean> {
  try {
    deadline.throwIfAborted()
    const response = await send(`${origin}/health`, {
      method: "HEAD",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([deadline, AbortSignal.timeout(RECOVERY_HEALTH_TIMEOUT_MS)]),
    })
    return response.ok && /^[1-9]\d*$/.test(response.headers.get("x-swiz-daemon-pid") ?? "")
  } catch {
    return false
  }
}

async function recoverDaemonTimeout(
  result: DaemonDispatchResult,
  canonicalEvent: string,
  hookEventName: string,
  payloadStr: string,
  transport: DispatchTransport
): Promise<DaemonDispatchResult> {
  if (result.kind !== "timeout") return result
  // Count transport failures before an identity check converts them to advisories.
  if (transport.cwd) {
    const { recordClientTimeout } = await import("./client-timeouts.ts")
    await recordClientTimeout(transport.port, canonicalEvent, transport.cwd, transport.budgetMs)
  }
  if (!identityHookApplies(canonicalEvent, payloadStr)) return result
  const { unverifiedIdentityResponse } = await import("../github-hook-identity.ts")
  const advisory = unverifiedIdentityResponse(canonicalEvent, payloadStr)
  return advisory
    ? {
        kind: "response",
        response: await formatRecoveryOutput(
          advisory,
          canonicalEvent,
          hookEventName,
          JSON.parse(payloadStr)
        ),
      }
    : result
}

async function retryIdentityDispatch(
  skipped: DaemonDispatchResult,
  event: { canonicalEvent: string; hookEventName: string },
  payloadStr: string,
  transport: DispatchTransport,
  send: (unavailable: Record<string, any>) => Promise<DaemonDispatchResult>
): Promise<DaemonDispatchResult> {
  const { canonicalEvent, hookEventName } = event
  if (!identityHookApplies(canonicalEvent, payloadStr)) return skipped
  const { unverifiedIdentityResponse } = await import("../github-hook-identity.ts")
  const advisory = unverifiedIdentityResponse(canonicalEvent, payloadStr, "unavailable")
  if (!advisory) return skipped
  const unavailable = await formatRecoveryOutput(
    advisory,
    canonicalEvent,
    hookEventName,
    JSON.parse(payloadStr)
  )
  if (!(await probeDaemonHealth(transport)) || transport.deadline.aborted)
    return { kind: "response", response: unavailable }
  return send(unavailable)
}

interface DispatchTransport {
  origin: string
  port: number
  cwd?: string
  budgetMs: number
  agentOutput: boolean
  send: NonNullable<DaemonDispatchOptions["fetch"]>
  deadline: AbortSignal
}

function createDispatchTransport(
  canonicalEvent: string,
  payloadStr: string,
  options: DaemonDispatchOptions
): DispatchTransport {
  const budgetMs = options.timeoutMs ?? daemonClientTimeoutMs(canonicalEvent, payloadStr)
  const port = daemonPort()
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    cwd: options.cwd,
    budgetMs,
    agentOutput: options.agentOutput === true,
    send: options.fetch ?? fetch,
    deadline: AbortSignal.timeout(budgetMs),
  }
}

export async function tryDaemonDispatch(
  canonicalEvent: string,
  hookEventName: string,
  payloadStr: string,
  options: DaemonDispatchOptions = {}
): Promise<DaemonDispatchResult> {
  if (process.env.SWIZ_NO_DAEMON === "1") return { kind: "unavailable" }
  const inBackoff = daemonInBackoff()
  if (inBackoff && !identityHookApplies(canonicalEvent, payloadStr)) return { kind: "unavailable" }
  const transport = createDispatchTransport(canonicalEvent, payloadStr, options)
  const circuitPath = resolveCircuitPath(options, transport.port)
  const entry = circuitPath ? await enterCircuit(circuitPath) : null
  const send = async (unavailable?: Record<string, any>): Promise<DaemonDispatchResult> => {
    const result = await requestDaemonDispatch(canonicalEvent, hookEventName, payloadStr, transport)
    if (
      unavailable &&
      (result.kind === "unavailable" || (result.kind === "response" && result.response.error))
    )
      return { kind: "response", response: unavailable }
    if (result.kind === "response") lastDaemonFailureAt = 0
    if (circuitPath && entry) await settleCircuit(circuitPath, entry, result.kind)
    return recoverDaemonTimeout(result, canonicalEvent, hookEventName, payloadStr, transport)
  }
  if (!inBackoff && entry?.mode !== "open") return send()
  const skipped: DaemonDispatchResult = inBackoff
    ? { kind: "unavailable" }
    : { kind: "timeout", skipped: true }
  return retryIdentityDispatch(
    skipped,
    { canonicalEvent, hookEventName },
    payloadStr,
    transport,
    send
  )
}

export async function formatDaemonTimeout(
  result: Extract<DaemonDispatchResult, { kind: "timeout" }>,
  { canonicalEvent, hookEventName }: { canonicalEvent: string; hookEventName: string },
  payload: Record<string, any>,
  guidance: Record<string, any> | null,
  budgetMs = daemonClientTimeoutMs(canonicalEvent, JSON.stringify(payload))
): Promise<Record<string, any>> {
  const outcome =
    daemonDispatchPolicy(canonicalEvent).timeoutFallback === "block"
      ? "blocking the unchecked injected command"
      : "allowing without local re-run"
  process.stderr.write(
    result.skipped
      ? `swiz daemon timed out on a recent dispatch; skipping it for ${canonicalEvent} ` +
          `and ${outcome}\n`
      : `swiz daemon did not answer ${canonicalEvent} within ${budgetMs}ms; ${outcome}\n`
  )
  if (DISPATCH_ROUTES[canonicalEvent] === "context") {
    const systemMessage = result.skipped
      ? "Swiz skipped context hooks while the daemon recovers from a timeout."
      : `Swiz skipped context hooks because the daemon timed out (${budgetMs / 1000}s budget).`
    const notice = await formatRecoveryOutput(
      { systemMessage },
      canonicalEvent,
      hookEventName,
      payload
    )
    const { claimTimeoutNotice } = await import("./client-timeouts.ts")
    if (Object.keys(notice).length && (await claimTimeoutNotice(daemonPort()))) {
      return mergeDependencyGuidance(notice, guidance)
    }
  }
  return guidance ?? formatRecoveryOutput({}, canonicalEvent, hookEventName, payload)
}

export function enrichDispatchPayload(
  payload: Record<string, any>,
  agentId?: string,
  processStartedAt?: number
): void {
  if (!payload._terminal) payload._terminal = detectDispatchTerminal()
  payload._env = callerEnv(payload._env ?? process.env) ?? {}
  if (agentId && !payload._agent) payload._agent = agentId
  if (processStartedAt !== undefined) {
    payload._swizTiming = { cliBootstrapMs: Math.max(0, performance.now() - processStartedAt) }
  }
}
