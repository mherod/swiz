/**
 * Hook execution engine — runs individual hooks, classifies responses,
 * and implements the three dispatch strategies (preToolUse, blocking, context).
 *
 * Extracted from src/commands/dispatch.ts (issue #84).
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { appendFile } from "node:fs/promises"
import { join } from "node:path"
import { merge } from "lodash-es"
import { debugLog } from "../debug.ts"
import { SwizHookExit, withInlineSwizHookRun } from "../inline-hook-context.ts"
import { evalCondition, type HookGroup, hookIdentifier, isInlineHookDef } from "../manifest.ts"
import { runSwizHook, type SwizHook, type SwizHookRunContext } from "../SwizHook.ts"
import { hookBaseSchema, hookOutputSchema } from "../schemas.ts"
import { swizDispatchLogPath } from "../temp-paths.ts"
import {
  extractFileEditTargetPaths,
  isEditTool,
  isNotebookTool,
  isShellTool,
  isTaskCreateTool,
  isTaskGetTool,
  isTaskListTool,
  isTaskTool,
  isTaskUpdateTool,
  isWriteTool,
  type ToolMatcherRecord,
} from "../tool-matchers.ts"
import { hasNonEmptyHookOutput, messageFromUnknownError } from "../utils/hook-json-helpers.ts"
import { getHookSpecificOutput } from "../utils/hook-specific-output.ts"
import { spawnWithTimeout } from "../utils/process-utils.ts"
import { isWithinCooldown, markHookCooldown } from "./filters.ts"
import {
  projectMonitorBashPayload,
  restrictMonitorBashOutput,
  usesMonitorBashAlias,
} from "./monitor-shell.ts"
import { GITHUB_IDENTITY_HOOK_TIMEOUT_SEC } from "./timeouts.ts"
import { getWorkerPool } from "./worker-pool.ts"
import {
  classifyHookOutput,
  DEFAULT_TIMEOUT,
  extractCallerEnv,
  extractPayloadCwd,
  extractPayloadSessionId,
  HOOKS_DIR,
  resolveHookTimeoutSec,
  SIGKILL_GRACE_MS,
} from "./worker-types.ts"

// ─── Module-level constants ─────────────────────────────────────────────────

const LOG_PATH = swizDispatchLogPath()

// Re-export for barrel (index.ts) and downstream consumers.
export { classifyHookOutput, DEFAULT_TIMEOUT }
export {
  didWriteDispatchResponse,
  markDispatchResponseWritten,
  resetDispatchResponseWriteState,
  writeResponse,
} from "./cli-output.ts"

/** Slow-hook threshold: hooks taking longer than this are flagged in the log.
 *  Configurable via SWIZ_SLOW_HOOK_THRESHOLD_MS env var. Default: 3 seconds. */
const SLOW_HOOK_THRESHOLD_MS = Number(process.env.SWIZ_SLOW_HOOK_THRESHOLD_MS) || 3_000

// ─── Hook property accessors ───────────────────────────────────────────────
// Consolidate the pattern of extracting properties that differ between inline
// and subprocess hooks: isInlineHookDef(hook) ? hook.hook.property : hook.property

export function getHookTimeout(hook: HookDef): number | undefined {
  return isInlineHookDef(hook) ? hook.hook.timeout : hook.timeout
}

function getHookCondition(hook: HookDef): string | undefined {
  return isInlineHookDef(hook) ? hook.hook.condition : hook.condition
}

function getHookCooldownSeconds(hook: HookDef): number | undefined {
  return isInlineHookDef(hook) ? hook.hook.cooldownSeconds : hook.cooldownSeconds
}

function getHookCooldownMode(hook: HookDef): "block-only" | "always" | undefined {
  return isInlineHookDef(hook) ? hook.hook.cooldownMode : hook.cooldownMode
}

function getHookCooldownScope(hook: HookDef): "session" | "repo" | undefined {
  return isInlineHookDef(hook) ? hook.hook.cooldownScope : hook.cooldownScope
}

/**
 * Resolve the cooldown key parts for a hook (issue #847). A session-scoped
 * hook whose payload carries no session id must not degrade to the shared
 * repo-scoped window — the cooldown is skipped entirely so the guard still
 * fires for every session.
 */
export function cooldownScopeFor(
  hook: HookDef,
  payloadStr: string,
  cwd: string
): HookCooldownScope {
  if (getHookCooldownScope(hook) !== "session") return { cwd }
  const sessionId = extractPayloadSessionId(payloadStr)
  if (sessionId) return { cwd, sessionId }
  if (getHookCooldownSeconds(hook)) {
    log(
      `   cooldown-bypass ${JSON.stringify({
        hook: hookIdentifier(hook),
        scope: "session",
        reason: "missing-session-id",
      })}`
    )
  }
  return { cwd, skipCooldown: true }
}

function isHookAsync(hook: HookDef): boolean {
  return isInlineHookDef(hook) ? !!hook.hook.async : !!hook.async
}

function getHookAsyncMode(hook: HookDef): "block-until-complete" | "fire-and-forget" | undefined {
  return isInlineHookDef(hook) ? hook.hook.asyncMode : hook.asyncMode
}

// ─── Hook execution types ────────────────────────────────────────────────────

export type HookStatus =
  | "ok"
  | "no-output"
  | "allow-with-reason"
  | "deny"
  | "block"
  | "slow"
  | "timeout"
  | "invalid-json"
  | "invalid-schema"
  | "error"
  | "skipped"
  | "aborted"

export type SkipReason = "condition-false" | "cooldown-active"

export interface HookExecution {
  file: string
  matcher?: string
  startTime: number
  endTime: number
  durationMs: number
  configuredTimeoutSec: number
  status: HookStatus
  skipReason?: SkipReason
  exitCode: number | null
  stdoutSnippet: string // bounded at 500 chars
  stderrSnippet: string // bounded at 500 chars
}

type HookDef = HookGroup["hooks"][number]

// ─── Debug logger ───────────────────────────────────────────────────────────

/** Per-dispatch log buffer. When a dispatch is active, lines accumulate here
 *  and are flushed as a single appendFile at the end. Falls back to per-line
 *  writes when called outside a dispatch context (e.g. direct test calls). */
type GlobalWithLogBufferStorage = typeof globalThis & {
  __swizDispatchLogBufferStorage?: AsyncLocalStorage<string[]>
}

function getLogBufferStorage(): AsyncLocalStorage<string[]> {
  const globalStorage = globalThis as GlobalWithLogBufferStorage
  globalStorage.__swizDispatchLogBufferStorage ??= new AsyncLocalStorage<string[]>()
  return globalStorage.__swizDispatchLogBufferStorage
}

export function log(msg: string): void {
  const buffer = getLogBufferStorage().getStore()
  if (buffer) {
    buffer.push(`${msg}\n`)
  } else {
    appendFile(LOG_PATH, `${msg}\n`).catch(() => {})
  }
  debugLog(msg)
}

/**
 * Run `fn` inside a per-dispatch log buffer context.
 * All `log()` calls within `fn` (including nested async work that inherits
 * the async context) are accumulated and flushed as a single `appendFile`
 * when `fn` resolves or rejects — regardless of early returns or exceptions.
 */
export async function withLogBuffer<T>(fn: () => Promise<T>): Promise<T> {
  const buffer: string[] = []
  return getLogBufferStorage().run(buffer, async () => {
    try {
      return await fn()
    } finally {
      if (buffer.length > 0) {
        appendFile(LOG_PATH, buffer.join("")).catch(() => {})
      }
    }
  })
}

export function logHeader(
  event: string,
  hookEventName: string,
  toolName?: string,
  trigger?: string
): void {
  const ts = new Date().toISOString()
  const pid = process.pid
  log(`\n── ${ts} ── ${event} (hookEventName=${hookEventName}, pid=${pid}) ──`)
  if (toolName) log(`   tool: ${toolName}`)
  if (trigger) log(`   trigger: ${trigger}`)
}

function formatHookTarget(file: string, matcher?: string): string {
  return `${file}${matcher ? ` [${matcher}]` : ""}`
}

// ─── Performance logging ─────────────────────────────────────────────────────

/**
 * Log a slow-hook warning when durationMs exceeds thresholdMs.
 * Returns true when the hook is considered slow, false otherwise.
 * Exported for unit testing.
 */
export function logSlowHook(
  file: string,
  durationMs: number,
  thresholdMs: number = SLOW_HOOK_THRESHOLD_MS
): boolean {
  if (durationMs <= thresholdMs) return false
  log(`   ⚠ SLOW HOOK: ${file} took ${durationMs}ms (threshold: ${thresholdMs}ms)`)
  return true
}

/** Log a summary of all hooks considered slow. Exported for strategies. */
export function logSlowHookSummary(executions: HookExecution[]): void {
  const slowHooks = executions.filter((e) => e.status === "slow").map((e) => e.file)
  if (slowHooks.length > 0) {
    log(`   ⚠ slow-hook summary (${slowHooks.length}): ${slowHooks.join(", ")}`)
  }
}

// ─── Cross-agent matcher ────────────────────────────────────────────────────

export function toolMatchesToken(toolName: string, token: string): boolean {
  if (/^mcp__[\w-]+__\.\*$/.test(token)) {
    const prefix = token.slice(0, -2)
    return toolName.startsWith(prefix) && toolName.length > prefix.length
  }
  const toolMatchers = [
    isShellTool,
    isEditTool,
    isWriteTool,
    isNotebookTool,
    isTaskCreateTool,
    isTaskUpdateTool,
    isTaskListTool,
    isTaskGetTool,
  ]
  for (const matcher of toolMatchers) {
    if (matcher(toolName) && matcher(token)) return true
  }

  // Broad "Task" family: only when token or toolName is the umbrella "Task"
  if (token === "Task" && isTaskTool(toolName)) return true
  if (toolName === "Task" && isTaskTool(token)) return true
  // Unknown tools only match exact
  return toolName === token
}

export function groupMatches(
  group: HookGroup,
  toolName: string | undefined,
  trigger: string | undefined,
  payload?: Record<string, any>
): boolean {
  if (!group.matcher) return true
  // SessionStart uses trigger types (startup/compact) not tool names
  if (trigger !== undefined) return group.matcher === trigger
  if (!toolName) return false
  return (
    group.matcher.split("|").some((part) => toolMatchesToken(toolName, part.trim())) ||
    usesMonitorBashAlias(group.matcher, payload)
  )
}

// ─── Hook execution ─────────────────────────────────────────────────────────

export interface HookRunResult {
  parsed: Record<string, any> | null
  execution: HookExecution
}

function getConfiguredTimeoutSec(timeoutSec?: number, inlineHookName?: string): number {
  const identityCap =
    inlineHookName === "pretooluse-github-identity" ||
    inlineHookName === "posttooluse-github-identity"
      ? GITHUB_IDENTITY_HOOK_TIMEOUT_SEC
      : undefined
  const baseTimeoutSec = resolveHookTimeoutSec(timeoutSec, process.env, identityCap)
  const testTimeoutSec = process.env.SWIZ_TEST_HOOK_TIMEOUT_SEC
    ? parseInt(process.env.SWIZ_TEST_HOOK_TIMEOUT_SEC, 10)
    : 0
  return Math.max(baseTimeoutSec, testTimeoutSec)
}

function logHookOutput(trimmed: string, exitCode: number | null, stderrTrimmed: string): void {
  if (stderrTrimmed) log(`   stderr: ${stderrTrimmed.slice(0, 500)}`)
  if (exitCode !== 0) log(`   exit=${exitCode}`)
  if (trimmed) log(`   stdout: ${trimmed.slice(0, 500)}`)
}

function buildAbortedResult(
  file: string,
  startTime: number,
  endTime: number,
  configuredTimeoutSec: number,
  exitCode: number | null
): HookRunResult {
  return {
    parsed: null,
    execution: {
      file,
      startTime,
      endTime,
      durationMs: endTime - startTime,
      configuredTimeoutSec,
      status: "aborted",
      exitCode,
      stdoutSnippet: "",
      stderrSnippet: "",
    },
  }
}

/**
 * Pre-parsed spawn context extracted once per dispatch from the enriched payload.
 * Threading this through avoids O(hooks) JSON.parse + env-merge allocations.
 */
export interface PreParsedSpawnContext {
  /** Working directory for hook subprocesses (from payload `cwd`). */
  spawnCwd: string | undefined
  /** Merged caller + process env for hook subprocesses (null when `_env` absent). */
  spawnEnv: Record<string, string | undefined> | undefined
}

/**
 * Apply the dispatch payload's `_env` to `process.env` so in-process (daemon)
 * hooks see the same environment as subprocess hooks. The caller's environment
 * is already allowlisted by `buildAllowlistedEnv` in dispatch.ts.
 * Returns a cleanup function that restores the originals.
 */
export function applyDispatchEnv(payloadStr: string): () => void {
  const saved: Array<[string, string | undefined]> = []
  try {
    const parsed = JSON.parse(payloadStr) as Record<string, any>
    const env = parsed._env
    if (!env || typeof env !== "object" || Array.isArray(env)) return () => {}
    for (const [key, value] of Object.entries(env as Record<string, string>)) {
      if (typeof value !== "string") continue
      saved.push([key, process.env[key]])
      process.env[key] = value
    }
  } catch {
    return () => {}
  }
  return () => {
    for (const [key, original] of saved) {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    }
  }
}

/** Parse spawn context from the enriched payload string ONCE per dispatch. */
export function buildSpawnContext(payloadStr: string): PreParsedSpawnContext {
  let spawnCwd: string | undefined
  let spawnEnv: Record<string, string | undefined> | undefined
  try {
    const parsed = JSON.parse(payloadStr) as Record<string, any>
    const rawCwd = parsed.cwd
    if (typeof rawCwd === "string" && rawCwd.trim()) {
      spawnCwd = rawCwd.trim()
    }
    const env = parsed._env
    if (env && typeof env === "object" && !Array.isArray(env)) {
      spawnEnv = merge({}, process.env, env as Record<string, string>)
    }
  } catch {
    // Malformed payload — use defaults
  }
  return { spawnCwd, spawnEnv }
}

function resolveSpawnOptions(
  file: string,
  payloadStr: string,
  spawnCtx?: PreParsedSpawnContext
): { cmd: string[]; cwd: string; env?: Record<string, string | undefined> } {
  const cmd = file.endsWith(".ts") ? ["bun", join(HOOKS_DIR, file)] : [join(HOOKS_DIR, file)]
  const spawnCwd = (spawnCtx ? spawnCtx.spawnCwd : extractPayloadCwd(payloadStr)) ?? process.cwd()
  const spawnEnv = spawnCtx
    ? spawnCtx.spawnEnv
    : (() => {
        const callerEnv = extractCallerEnv(payloadStr)
        return callerEnv ? merge({}, process.env, callerEnv) : undefined
      })()
  return { cmd, cwd: spawnCwd, env: spawnEnv }
}

export async function runHook(
  file: string,
  payloadStr: string,
  timeoutSec?: number,
  signal?: AbortSignal,
  spawnCtx?: PreParsedSpawnContext
): Promise<HookRunResult> {
  // If already aborted before we even spawn, return immediately.
  if (signal?.aborted) {
    const now = Date.now()
    return buildAbortedResult(file, now, now, getConfiguredTimeoutSec(timeoutSec), null)
  }

  const { cmd, cwd: spawnCwd, env: spawnEnv } = resolveSpawnOptions(file, payloadStr, spawnCtx)
  const startTime = Date.now()
  const configuredTimeoutSec = getConfiguredTimeoutSec(timeoutSec)

  // Each hook runs in its own process group so a timeout or abort takes its
  // descendants (git, gh, test runners) down with it instead of orphaning them.
  const result = await spawnWithTimeout(cmd, {
    cwd: spawnCwd,
    env: spawnEnv,
    stdin: payloadStr,
    timeoutMs: configuredTimeoutSec * 1000,
    signal,
    killProcessGroup: true,
    sigkillGraceMs: SIGKILL_GRACE_MS,
  })

  const endTime = Date.now()
  const exitCode = result.exitCode
  const trimmed = result.stdout.trim()
  const stderrTrimmed = result.stderr.trim()

  if (result.timedOut) {
    log(`   ⏱ TIMEOUT (${configuredTimeoutSec}s) — terminated ${file} and its process group`)
  }
  if (result.aborted) log(`   ⊘ ABORTED ${file} (another hook denied)`)
  if (result.killEscalated) {
    log(`   ⏱ SIGKILL escalation — ${file} did not exit after SIGTERM`)
  }
  if (result.outputAbandoned) {
    log(`   ⏱ ${file} left its output pipes open after SIGKILL — output dropped`)
  }

  logHookOutput(trimmed, exitCode, stderrTrimmed)

  // If aborted, treat as a clean skip — don't classify output from a killed process.
  if (result.aborted) {
    return buildAbortedResult(file, startTime, endTime, configuredTimeoutSec, exitCode ?? null)
  }

  const { parsed, status } = classifyHookOutput({
    timedOut: result.timedOut,
    trimmed,
    exitCode,
  })

  const execution: HookExecution = {
    file,
    startTime,
    endTime,
    durationMs: endTime - startTime,
    configuredTimeoutSec,
    status: status as HookStatus,
    exitCode: exitCode ?? null,
    stdoutSnippet: trimmed.slice(0, 500),
    stderrSnippet: stderrTrimmed.slice(0, 500),
  }

  return { parsed, execution }
}

/**
 * Check if the current tool payload is an Edit/Write targeting the hook's own
 * source file. Used to allow self-repair edits when a hook is broken.
 */
function isEditTargetingSelf(payloadStr: string, hookSourceFile: string): boolean {
  try {
    const payload = JSON.parse(payloadStr) as ToolMatcherRecord
    const toolName = String(payload.tool_name ?? "")
    if (!isEditTool(toolName) && !isWriteTool(toolName)) return false
    const targetPaths = extractFileEditTargetPaths(payload.tool_input)
    // Match by hook filename — direct edit paths may be absolute while
    // apply_patch headers are commonly relative to the project root.
    return targetPaths.some(
      (filePath) =>
        filePath.includes(`/hooks/${hookSourceFile}`) || filePath.endsWith(hookSourceFile)
    )
  } catch {
    return false
  }
}

function createSkippedExecution(
  hook: HookDef,
  matcher: string | undefined,
  skipReason: SkipReason
): HookExecution {
  const now = Date.now()
  const timeoutSec = getConfiguredTimeoutSec(
    getHookTimeout(hook),
    isInlineHookDef(hook) ? hook.hook.name : undefined
  )
  return {
    file: hookIdentifier(hook),
    ...(matcher && { matcher }),
    startTime: now,
    endTime: now,
    durationMs: 0,
    configuredTimeoutSec: timeoutSec,
    status: "skipped",
    skipReason,
    exitCode: null,
    stdoutSnippet: "",
    stderrSnippet: "",
  }
}

async function tryRecordSkippedHook(
  hook: HookDef,
  matcher: string | undefined,
  scope: HookCooldownScope,
  executions: HookExecution[]
): Promise<boolean> {
  const id = hookIdentifier(hook)
  const condition = getHookCondition(hook)
  if (!(await evalCondition(condition))) {
    log(`   ⏭ ${id} [condition false, skipping]`)
    executions.push(createSkippedExecution(hook, matcher, "condition-false"))
    return true
  }
  const cooldownSeconds = getHookCooldownSeconds(hook)
  if (
    cooldownSeconds &&
    !scope.skipCooldown &&
    (await isWithinCooldown(id, cooldownSeconds, scope.cwd, scope.sessionId))
  ) {
    log(`   ⏭ ${id} [cooldown active, skipping]`)
    executions.push(createSkippedExecution(hook, matcher, "cooldown-active"))
    return true
  }
  return false
}

/**
 * Cooldown sentinel key parts: cwd always; sessionId only for session-scoped
 * hooks; skipCooldown when a session-scoped hook has no session id to key by.
 */
export interface HookCooldownScope {
  cwd: string
  sessionId?: string
  skipCooldown?: boolean
}

/**
 * Finalize a hook execution record: apply matcher, detect slow hooks, and
 * start the cooldown timer when applicable.
 *
 * Default `cooldownMode` is `block-only`: timer starts only after deny/block.
 * With `cooldownMode: "always"`, the timer starts after every run (including
 * allow / context-only), as long as the hook returns normally — inline hooks
 * must not call `process.exit` before returning, or cooldown will not record.
 */
function finalizeExecution(
  execution: HookExecution,
  matcher: string | undefined,
  hook: HookDef,
  scope: HookCooldownScope,
  parsed: Record<string, any> | null
): HookExecution {
  if (matcher) execution.matcher = matcher
  if (execution.status === "ok" && logSlowHook(execution.file, execution.durationMs)) {
    execution.status = "slow"
  }

  const cooldownSeconds = getHookCooldownSeconds(hook)
  if (!cooldownSeconds) return execution

  const cooldownMode = getHookCooldownMode(hook)
  const alwaysMode = cooldownMode === "always"
  const blockResult = parsed !== null && (isDeny(parsed) || isBlock(parsed))
  if ((alwaysMode || blockResult) && !scope.skipCooldown) {
    void markHookCooldown(hookIdentifier(hook), scope.cwd, scope.sessionId)
  }
  return execution
}

export { INTERNAL_DISPATCH_RESPONSE_KEYS, stripInternalDispatchFields } from "./dispatch-wire.ts"

// ─── Response classification ────────────────────────────────────────────────

/**
 * PreToolUse denial: checks `permissionDecision` in hookSpecificOutput
 * (the PreToolUse-specific pattern) and falls back to top-level `decision`
 * for hooks that use the generic deny/block format.
 */
export function isDeny(resp: Record<string, any>): boolean {
  const hso = getHookSpecificOutput(resp)
  if (hso?.permissionDecision === "deny") return true
  if (resp.decision === "deny" || resp.decision === "block") return true
  if (resp.continue === false) return true
  return hso?.decision === "deny" || hso?.decision === "block" || false
}

export function isAllowWithReason(resp: Record<string, any>): boolean {
  const hso = getHookSpecificOutput(resp)
  return hso?.permissionDecision === "allow" && typeof hso?.permissionDecisionReason === "string"
}

export function extractAllowReason(resp: Record<string, any>): string | null {
  const hso = getHookSpecificOutput(resp)
  if (hso?.permissionDecision === "allow" && typeof hso?.permissionDecisionReason === "string") {
    return hso.permissionDecisionReason as string
  }
  return null
}

/**
 * Stop/PostToolUse block: checks top-level `decision` and `continue`
 * (the blocking-strategy pattern). Does not check `permissionDecision`
 * which is PreToolUse-specific.
 */
export function isBlock(resp: Record<string, any>): boolean {
  if (resp.decision === "block" || resp.decision === "deny") return true
  if (resp.continue === false) return true
  const hso = getHookSpecificOutput(resp)
  return hso?.decision === "block" || hso?.decision === "deny" || false
}

/**
 * Per-hook context string for merging in blocking/context strategies.
 * Only `hookSpecificOutput.additionalContext` counts — top-level `systemMessage`
 * is for the merged dispatch envelope / UI preview, not per-hook aggregation.
 */
export function extractContext(resp: Record<string, any>): string | null {
  const hso = getHookSpecificOutput(resp)
  const ctx = hso?.additionalContext
  return typeof ctx === "string" && ctx.trim() ? ctx.trim() : null
}

// ─── Concurrent hook runner ──────────────────────────────────────────────────

/**
 * Flat entry representing one synchronous hook with its group context,
 * used by the concurrent fan-out helpers.
 */
export interface HookEntry {
  hook: HookDef
  matcher: string | undefined
}

/** True when the hook runs in the sync pipeline (non-async or `async` + block-until-complete). */
export function runsInSyncPipeline(hook: HookDef): boolean {
  if (!isHookAsync(hook)) return true
  return getHookAsyncMode(hook) === "block-until-complete"
}

/** True when the hook is async and should use `launchAsyncHooks` (fire-and-forget path). */
export function isAsyncFireAndForgetHook(hook: HookDef): boolean {
  if (!isHookAsync(hook)) return false
  return getHookAsyncMode(hook) !== "block-until-complete"
}

/** Collect all sync hooks from all groups into a flat ordered list. Exported for unit tests. */
export function flatSyncHooks(groups: HookGroup[]): HookEntry[] {
  const entries: HookEntry[] = []
  for (const group of groups) {
    for (const hook of group.hooks) {
      if (runsInSyncPipeline(hook)) entries.push({ hook, matcher: group.matcher })
    }
  }
  return entries
}

/**
 * Execute an inline SwizHook in-process. Parses the JSON payload, calls
 * hook.run(), and wraps the result in a HookRunResult — same shape as the
 * subprocess path so strategies need no special-casing.
 */
async function runInlineHook(
  hook: SwizHook,
  payloadStr: string,
  signal?: AbortSignal
): Promise<HookRunResult> {
  if (signal?.aborted) {
    const now = Date.now()
    return buildAbortedResult(
      hook.name,
      now,
      now,
      getConfiguredTimeoutSec(hook.timeout, hook.name),
      null
    )
  }

  const startTime = Date.now()
  const configuredTimeoutSec = getConfiguredTimeoutSec(hook.timeout, hook.name)
  const timeoutMs = configuredTimeoutSec * 1000

  // In-process code cannot be killed, so the timeout is enforced by abandoning
  // the run and aborting its signal — hooks that pass `context.signal` to their
  // subprocesses get those terminated too.
  // The combined signal keeps following the dispatch signal after the hook
  // returns, so work a hook left running is still cancelled by a later abort.
  const controller = new AbortController()
  const hookSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`${hook.name} exceeded its ${configuredTimeoutSec}s timeout`))
      resolve("timeout")
    }, timeoutMs)
  })
  const run = executeInlineHookWithErrorHandling(hook, payloadStr, {
    signal: hookSignal,
    timeoutMs,
  })
  const outcome = await Promise.race([run, timedOut])
  clearTimeout(timer)
  if (outcome === "timeout") {
    run.catch(() => {})
    log(`   ⏱ TIMEOUT (${configuredTimeoutSec}s) — inline ${hook.name} abandoned, abort signalled`)
  }
  const { parsed, status, stderrSnippet }: Awaited<typeof run> =
    outcome === "timeout" ? { parsed: null, status: "timeout", stderrSnippet: "" } : outcome
  const endTime = Date.now()

  return {
    parsed,
    execution: {
      file: hook.name,
      startTime,
      endTime,
      durationMs: endTime - startTime,
      configuredTimeoutSec,
      status,
      exitCode: status === "error" ? 1 : 0,
      stdoutSnippet: parsed ? JSON.stringify(parsed).slice(0, 500) : "",
      stderrSnippet,
    },
  }
}

/** Helper to isolate error handling and parsing logic from runInlineHook. */
async function executeInlineHookWithErrorHandling(
  hook: SwizHook,
  payloadStr: string,
  context: SwizHookRunContext
): Promise<{
  parsed: Record<string, any> | null
  status: HookStatus
  stderrSnippet: string
}> {
  try {
    const input = JSON.parse(payloadStr)
    const validation = hookBaseSchema.safeParse(input)
    if (!validation.success) {
      throw new Error(`Invalid hook input: ${validation.error}`)
    }
    const output = await withInlineSwizHookRun(async () => runSwizHook(hook, input, context))
    if (hasNonEmptyHookOutput(output)) {
      const out = output as Record<string, any>
      const outParsed = hookOutputSchema.safeParse(out)
      if (!outParsed.success) {
        log(`   ⚠ ${hook.name} [inline hook output failed hookOutputSchema]`)
        return { parsed: out, status: "invalid-schema", stderrSnippet: "" }
      }
      return { parsed: outParsed.data as Record<string, any>, status: "ok", stderrSnippet: "" }
    }
    return { parsed: null, status: "no-output", stderrSnippet: "" }
  } catch (err) {
    if (err instanceof SwizHookExit) {
      const o = err.output as Record<string, any>
      const op = hookOutputSchema.safeParse(o)
      if (!op.success) {
        log(`   ⚠ ${hook.name} [SwizHookExit output failed hookOutputSchema]`)
        return { parsed: o, status: "invalid-schema", stderrSnippet: "" }
      }
      return {
        parsed: op.data as Record<string, any>,
        status: "ok",
        stderrSnippet: "",
      }
    }
    const msg = messageFromUnknownError(err)
    log(`   ⚠ ${hook.name} [inline error: ${msg}]`)
    return { parsed: null, status: "error", stderrSnippet: msg.slice(0, 500) }
  }
}

/** Helper to create an aborted HookExecution with the right timeout value. */
function createAbortedExecution(
  id: string,
  hook: HookDef,
  now: number = Date.now()
): HookExecution {
  const timeoutSec = getConfiguredTimeoutSec(
    getHookTimeout(hook),
    isInlineHookDef(hook) ? hook.hook.name : undefined
  )
  return {
    file: id,
    startTime: now,
    endTime: now,
    durationMs: 0,
    configuredTimeoutSec: timeoutSec,
    status: "aborted",
    exitCode: null,
    stdoutSnippet: "",
    stderrSnippet: "",
  }
}

/**
 * Run a single hook entry concurrently: first check skip conditions, then
 * execute the hook if not skipped. Returns the execution record and parsed
 * response (null when skipped or no valid JSON).
 * Exported for use in strategy implementations.
 */
export async function runEntry(
  entry: HookEntry,
  payloadStr: string,
  cwd: string,
  signal?: AbortSignal,
  spawnCtx?: PreParsedSpawnContext
): Promise<{
  execution: HookExecution
  parsed: Record<string, any> | null
}> {
  const { hook, matcher } = entry
  const id = hookIdentifier(hook)

  // Check abort before skip-condition evaluation to avoid unnecessary work.
  if (signal?.aborted) {
    return { execution: createAbortedExecution(id, hook), parsed: null }
  }

  const skipExecs: HookExecution[] = []
  const scope = cooldownScopeFor(hook, payloadStr, cwd)
  if (await tryRecordSkippedHook(hook, matcher, scope, skipExecs)) {
    return { execution: skipExecs[0]!, parsed: null }
  }

  log(`   → ${formatHookTarget(id, matcher)}`)

  let result: { parsed: Record<string, any> | null; execution: HookExecution }
  const monitorProjection = projectMonitorBashPayload(payloadStr, matcher)
  const hookPayloadStr = monitorProjection ?? payloadStr

  if (isInlineHookDef(hook)) {
    result = await runInlineHook(hook.hook, hookPayloadStr, signal)
  } else {
    result = await runHook(hook.file, hookPayloadStr, hook.timeout, signal, spawnCtx)
  }
  result.parsed = restrictMonitorBashOutput(result.parsed, monitorProjection !== null)

  // Self-repair: when a hook errors and the current Edit/Write targets the
  // hook's own source file, allow the edit through so the fix can be applied.
  // Without this, a broken hook blocks all edits — including edits to itself.
  if (result.execution.status === "error") {
    const hookSourceFile = isInlineHookDef(hook) ? hook.hook.name : hook.file
    if (isEditTargetingSelf(payloadStr, hookSourceFile)) {
      log(`   ↻ ${id} errored but edit targets its source — allowing self-repair`)
      result.parsed = null
      result.execution.status = "ok"
    }
  }

  finalizeExecution(result.execution, matcher, hook, scope, result.parsed)
  return result
}

// ─── Dispatch strategy helpers ───────────────────────────────────────────────

/** Fire async hooks — fire-and-forget in CLI, awaited with timeout in daemon.
 *  When a dispatch-level abort signal is provided, in-flight daemon-context
 *  hooks are killed via the worker pool's abort propagation. */
function scheduleAsyncHookEntry(
  hook: HookDef,
  payloadStr: string,
  ctx: {
    pool: ReturnType<typeof getWorkerPool> | null
    daemonContext: boolean | undefined
    signal: AbortSignal | undefined
    promises: Promise<void>[]
    spawnCtx?: PreParsedSpawnContext
  }
): void {
  const { pool, daemonContext, signal, promises, spawnCtx } = ctx
  const id = hookIdentifier(hook)

  if (isInlineHookDef(hook)) {
    // Inline async hooks run in-process — no worker pool needed.
    log(`   → ${id} [async, inline]`)
    const p = runInlineHook(hook.hook, payloadStr, signal)
      .then(() => {})
      .catch((err) => {
        log(`   ⚠ ${id} [async inline error: ${err}]`)
      })
    if (daemonContext) promises.push(p)
    return
  }

  const timeout = resolveHookTimeoutSec(hook.timeout)
  if (daemonContext && pool) {
    log(`   → ${id} [async, daemon-awaited]`)
    const p = pool
      .runHook(hook.file, payloadStr, timeout, signal)
      .then(() => {})
      .catch((err) => {
        log(`   ⚠ ${id} [async error: ${err}]`)
      })
    promises.push(p)
  } else {
    log(`   → ${id} [async, fire-and-forget]`)
    runHook(hook.file, payloadStr, hook.timeout, signal, spawnCtx)
      .then(() => {})
      .catch(() => {})
  }
}

interface AsyncHookEntry extends HookEntry {
  id: string
}

async function filterEligibleAsyncEntries(
  asyncEntries: AsyncHookEntry[],
  signal?: AbortSignal
): Promise<AsyncHookEntry[]> {
  const conditionResults = await Promise.all(
    asyncEntries.map(({ hook }) =>
      evalCondition(isInlineHookDef(hook) ? hook.hook.condition : hook.condition)
    )
  )

  const eligible: AsyncHookEntry[] = []
  for (let i = 0; i < asyncEntries.length; i++) {
    const entry = asyncEntries[i]!
    if (!conditionResults[i]) {
      log(`   ⏭ ${entry.id} [condition false, skipping]`)
      continue
    }
    if (signal?.aborted) {
      log(`   ⏭ ${entry.id} [async, dispatch aborted]`)
      continue
    }
    eligible.push(entry)
  }
  return eligible
}

function initWorkerPoolIfNeeded(
  daemonContext: boolean | undefined,
  eligibleEntries: Array<{ hook: HookDef; id: string }>,
  workerPoolProvider: () => ReturnType<typeof getWorkerPool>
): ReturnType<typeof getWorkerPool> | null {
  const needsWorkerPool =
    daemonContext && eligibleEntries.some(({ hook }) => !isInlineHookDef(hook))
  const pool = needsWorkerPool ? workerPoolProvider() : null
  if (pool) pool.initialize()
  return pool
}

export async function launchAsyncHooks(
  groups: HookGroup[],
  payloadStr: string,
  daemonContext?: boolean,
  signal?: AbortSignal,
  options: {
    spawnCtx?: PreParsedSpawnContext
    workerPoolProvider?: () => ReturnType<typeof getWorkerPool>
  } = {}
): Promise<void> {
  const { spawnCtx, workerPoolProvider = getWorkerPool } = options
  const asyncEntries: AsyncHookEntry[] = groups.flatMap((group) =>
    group.hooks.filter(isAsyncFireAndForgetHook).map((h) => ({
      hook: h,
      id: hookIdentifier(h),
      matcher: group.matcher,
    }))
  )
  if (asyncEntries.length === 0) return

  const eligibleEntries = await filterEligibleAsyncEntries(asyncEntries, signal)
  if (eligibleEntries.length === 0) return

  const promises: Promise<void>[] = []
  const pool = initWorkerPoolIfNeeded(daemonContext, eligibleEntries, workerPoolProvider)

  for (const { hook, matcher } of eligibleEntries) {
    const hookPayloadStr = projectMonitorBashPayload(payloadStr, matcher) ?? payloadStr
    scheduleAsyncHookEntry(hook, hookPayloadStr, {
      pool,
      daemonContext,
      signal,
      promises,
      spawnCtx,
    })
  }
  if (daemonContext && promises.length > 0) {
    log(`   awaiting ${promises.length} async hook(s) in daemon context`)
    await Promise.all(promises)
  }
}
