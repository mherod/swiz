import { merge } from "lodash-es"
import { type HookDef, type HookGroup, hookIdentifier, isInlineHookDef } from "../hook-types.ts"
import type { HookOutput } from "../schemas.ts"
import { readStopFinding, type StopFinding, selectStopAction } from "../stop-actions.ts"
import { validateStopRewrite } from "../stop-feedback.ts"
import { withStopFocus } from "../stop-focus.ts"
import { mergeHookSpecificOutputClone } from "../utils/hook-specific-output.ts"
import { codexToolFeedback, type ToolFinding } from "./codex-tool-feedback.ts"
import { orderHookContexts } from "./context-order.ts"
import { injectDeadlinePayloadContext } from "./deadline-context.ts"
import { coerceDispatchAgentEnvelopeInPlace } from "./dispatch-zod-surfaces.ts"
import { extractContext, type HookExecution, isBlock, log } from "./engine.ts"
import type { EnrichedDispatchPayload } from "./execute.ts"
import {
  offerStopReport,
  readStopReports,
  repeatedStopHooks,
  reportedStopMessage,
  type StopReports,
  stopHookName,
} from "./stop-issue-reports.ts"
import { isStopLikeDispatchEvent, normalizeStopDispatchResponseInPlace } from "./stop-response.ts"
import {
  type HookExecutionStrategy,
  type HookStrategyContext,
  runStrategyPipeline,
} from "./strategy-base.ts"

/** Stop dispatches have a few seconds in all, and the agent waits for them. */
const STOP_AUTO_STEER_TIMEOUT_MS = 4_000

/** Resolved auto-steer context from an enriched payload. */
interface StopAutoSteerContext {
  sessionId: string
  safeSession: string
  terminalApp: string
  /** Parsed payload (carries `_lastUserMessageAt`/`transcript_path`) for the grace-window check. */
  graceInput: Record<string, any>
}

function mergeHookContexts(contexts: string[], hookEventName: string): string | null {
  if (contexts.length === 0) return null
  const ordered = orderHookContexts(contexts, hookEventName)
  return ordered.join("\n\n")
}

function normalizedContextText(text: string): string {
  return text.trim().replace(/\s+/g, " ")
}

function appendContext(existing: unknown, mergedContext: string): string {
  const existingText = typeof existing === "string" ? existing.trim() : ""
  if (!existingText) return mergedContext

  const existingKey = normalizedContextText(existingText)
  const mergedKey = normalizedContextText(mergedContext)
  if (existingKey === mergedKey || existingKey.includes(mergedKey)) return existingText
  if (mergedKey.includes(existingKey)) return mergedContext
  return `${existingText}\n\n${mergedContext}`
}

async function resolveAutoSteerEnabled(
  payload: EnrichedDispatchPayload,
  sessionId: string
): Promise<boolean> {
  const injected = payload._effectiveSettings
  if (injected && typeof injected.autoSteer === "boolean") return injected.autoSteer
  const { isAutoSteerAvailable } = await import("../utils/auto-steer-helpers.ts")
  return (await isAutoSteerAvailable(sessionId)) !== null
}

async function resolveStopAutoSteerContext(
  enrichedPayloadStr: string
): Promise<StopAutoSteerContext | null> {
  const payload = JSON.parse(enrichedPayloadStr) as Record<string, any>
  const sessionId = (payload.session_id as string) ?? ""
  if (!sessionId) return null

  const autoSteerEnabled = await resolveAutoSteerEnabled(payload, sessionId)
  if (!autoSteerEnabled) return null

  const { sanitizeSessionId } = await import("../../src/session-id.ts")
  const safeSession = sanitizeSessionId(sessionId)
  if (!safeSession) return null

  const terminalApp = (payload._terminal as { app: string } | undefined)?.app ?? null
  if (!terminalApp) return null

  return { sessionId, safeSession, terminalApp, graceInput: payload }
}

async function tryOnSessionStopDelivery(enrichedPayloadStr: string): Promise<boolean> {
  const ctx = await resolveStopAutoSteerContext(enrichedPayloadStr)
  if (!ctx) return false

  const { getAutoSteerStore } = await import("../../src/auto-steer-store.ts")
  const store = getAutoSteerStore()
  if (!store.hasPending(ctx.safeSession, "on_session_stop")) return false

  const { autoSteerTargetFromPayload, deliverAutoSteer, renderQueuedAutoSteerRequest } =
    await import("../utils/auto-steer-helpers.ts")
  const opts = {
    ...autoSteerTargetFromPayload(ctx.graceInput),
    timeoutMs: STOP_AUTO_STEER_TIMEOUT_MS,
  }
  const sent = new Set<string>()
  let deliveredCount = 0
  let batch = store.consumeOne(ctx.safeSession, "on_session_stop")
  while (batch.length > 0) {
    const req = batch[0]!
    if (!sent.has(req.message)) {
      const message = await renderQueuedAutoSteerRequest(ctx.sessionId, req, ctx.graceInput)
      const delivery = await deliverAutoSteer(message, ctx.terminalApp, opts)
      if (delivery === "not-sent") {
        // Keep it for the next stop, and let this one run its hooks.
        store.requeue(req.id)
        break
      }
      if (delivery === "sent") {
        log(`   auto-steer: delivered on_session_stop message to terminal (${ctx.terminalApp})`)
      }
      sent.add(req.message)
    }
    deliveredCount++
    batch = store.consumeOne(ctx.safeSession, "on_session_stop")
  }
  if (deliveredCount === 0) return false
  log(`   on_session_stop: short-circuited ${deliveredCount} message(s) — skipping stop hooks`)
  return true
}

async function tryAutoSteerStopBlock(
  finalResponse: Record<string, any>,
  enrichedPayloadStr: string
): Promise<void> {
  const blockReason = (finalResponse as { reason?: string }).reason ?? ""
  if (!blockReason) return

  const ctx = await resolveStopAutoSteerContext(enrichedPayloadStr)
  if (!ctx) return

  const { getAutoSteerStore: getStore } = await import("../../src/auto-steer-store.ts")
  if (getStore().wasRecentlyDelivered(ctx.safeSession, blockReason, "on_session_stop")) return

  const { autoSteerTargetFromPayload, renderAutoSteerMessage, sendAutoSteer } = await import(
    "../utils/auto-steer-helpers.ts"
  )
  const message = await renderAutoSteerMessage(ctx.sessionId, blockReason, ctx.graceInput)
  const sent = await sendAutoSteer(validateStopRewrite(blockReason, message), ctx.terminalApp, {
    ...autoSteerTargetFromPayload(ctx.graceInput),
    timeoutMs: STOP_AUTO_STEER_TIMEOUT_MS,
  })
  if (!sent) return
  log(
    `   auto-steer: sent stop block reason to terminal (${ctx.terminalApp}) — converting to allow`
  )
  merge(finalResponse, { decision: "allow" })
}

/**
 * PostToolUse hooks are skipped entirely while a skill is recently active in
 * the current session — the agent is mid-skill and following its instructions,
 * so post-tool governance nudges are noise that derails the skill flow.
 * Fails closed (hooks run) when recency cannot be determined.
 */
export async function shouldSkipPostToolUseHooks(
  payload: Record<string, any>,
  cwd: string
): Promise<boolean> {
  try {
    const { isAnySkillRecentlyActive } = await import("../skill-utils.ts")
    return await isAnySkillRecentlyActive(payload, cwd)
  } catch {
    return false
  }
}

/**
 * File-based hook definitions cannot carry `sideEffect`, so these names stand
 * in for the flag. Inline hooks declare `sideEffect: true` on the hook itself;
 * `/commit` and `/push` are skills, so skipping a stateful hook during them
 * starves state that other gates read (#994).
 */
const SIDE_EFFECT_FILE_HOOKS = new Set([
  "posttooluse-upstream-sync-on-push.ts",
  "posttooluse-session-edits.ts",
])

/** True when a hook must keep running during the skill-recency skip window. */
export function runsDuringSkills(def: HookDef): boolean {
  if (isInlineHookDef(def)) return def.hook.sideEffect === true || def.hook.runDuringSkills === true
  return SIDE_EFFECT_FILE_HOOKS.has(hookIdentifier(def))
}

/**
 * Keep stateful hooks and explicitly opted-in failure diagnostics during the
 * skill-recency skip window. Other advisory hooks remain suppressed.
 * Exported for unit tests.
 */
export function keepSideEffectPostToolGroups(groups: HookGroup[]): HookGroup[] {
  const kept: HookGroup[] = []
  for (const group of groups) {
    const hooks = group.hooks.filter(runsDuringSkills)
    if (hooks.length > 0) kept.push({ ...group, hooks })
  }
  return kept
}

/** Minimum time (ms) to collect stop hook responses before processing.
 * Slower hooks (e.g. `stop-personal-repo-issues` which queries the GitHub API)
 * are valuable for long-term session guidance but get starved when a faster
 * file-based hook blocks first. This window lets all hooks race fairly. */
const STOP_COLLECTION_TIMEOUT_MS = 10_000

function applyMergedContextToResponse(
  finalResponse: HookOutput,
  contexts: string[],
  hookEventName: string
): void {
  const mergedContext = mergeHookContexts(contexts, hookEventName)
  if (mergedContext) {
    finalResponse.systemMessage = appendContext(finalResponse.systemMessage, mergedContext)

    const existingHso = mergeHookSpecificOutputClone(finalResponse, hookEventName)
    existingHso.additionalContext = mergedContext
    finalResponse.hookSpecificOutput = existingHso
  }
}

// Only record rendered advice, never tool input or updatedInput. Preserve the final
// instruction as well as the first diagnostic when a report exceeds the log budget.
function diagnosticText(text: string): string {
  if (text.length <= 8192) return text
  return `${text.slice(0, 6000)}\n… report text omitted …\n${text.slice(-2000)}`
}

function postToolDiagnostic(response: Record<string, any>, context: string | null): string {
  const report: Record<string, string> = {}
  for (const field of ["reason", "stopReason", "systemMessage"]) {
    const value = response[field]
    if (typeof value === "string" && value && value !== context)
      report[field] = diagnosticText(value)
  }
  if (context) report.additionalContext = diagnosticText(context)
  return JSON.stringify(report)
}

function collectPostToolAdvice(
  response: Record<string, any>,
  execution: HookExecution,
  findings: ToolFinding[]
): void {
  const context = extractContext(response)
  if (context) findings.push({ hook: execution.file, text: context })
  execution.stdoutSnippet = postToolDiagnostic(response, context)
}

/** Process non-stop blocking hook results, collecting contexts from all hooks.
 *  May have been aborted early, but still collects contexts
 *  from any hooks that completed before abort.
 *
 *  Exported for unit tests (see `strategies.test.ts`). */
export function processBlockingResults(
  results: Array<{ execution: HookExecution; parsed: Record<string, any> | null }>,
  executions: HookExecution[],
  finalResponse: HookOutput,
  hookEventName: string,
  codexPostTool?: { dispatchId?: string }
): void {
  const contexts: string[] = []
  const findings: ToolFinding[] = []
  let firstBlockHandled = false

  for (const { execution, parsed: resp } of results) {
    executions.push(execution)
    if (["skipped", "aborted"].includes(execution.status)) continue
    if (!resp) {
      log(`   ✓ ${execution.file} (no output)`)
      continue
    }

    if (isBlock(resp)) {
      log(`   ✗ BLOCK from ${execution.file}`)
      execution.status = "block"

      if (!firstBlockHandled) {
        // First block: copy its entire response as the final response
        merge(finalResponse, resp)
        firstBlockHandled = true
      }
    } else {
      log(`   ✓ ${execution.file} (ok)`)
    }

    if (codexPostTool) collectPostToolAdvice(resp, execution, findings)
    else contexts.push(extractContext(resp) ?? "")
  }

  if (codexPostTool) contexts.push(codexToolFeedback(findings, codexPostTool.dispatchId))
  applyMergedContextToResponse(finalResponse, contexts.filter(Boolean), hookEventName)
}

/** Only the shared Git check can confirm that a report covers the current outgoing range. */
function reportForFinding(finding: StopFinding, reports?: StopReports): string | undefined {
  if (finding.actions.some((action) => action.kind === "push")) return undefined
  return reports?.get(stopHookName(finding.file))
}

function processSingleStopResult(
  execution: HookExecution,
  resp: Record<string, any> | null,
  blockReasons: StopFinding[],
  advisories: StopFinding[],
  reports?: StopReports
): StopFinding | undefined {
  if (execution.status === "skipped" || execution.status === "aborted") return

  if (resp && isBlock(resp)) {
    // Preserve complete diagnostics in the existing hook execution log, not in the prompt.
    execution.stdoutSnippet = JSON.stringify(resp)
    const finding = readStopFinding(execution.file, resp)
    const issue = reportForFinding(finding, reports)
    if (issue) {
      log(`   ⚠ block from ${execution.file} waived, reported in ${issue}`)
      execution.status = "allow-with-reason"
      return issue.includes("#issuecomment-") ? finding : undefined
    }
    log(`   ✗ BLOCK from ${execution.file}`)
    execution.status = "block"
    blockReasons.push(finding)
    return
  }

  log(`   ✓ ${execution.file} (${resp ? "ok" : "no output"})`)
  if (!resp) return
  const advisory = readStopFinding(execution.file, resp)
  if (advisory.reason) {
    advisories.push(advisory)
    execution.stdoutSnippet = JSON.stringify(resp)
  }
  return undefined
}

function applyAggregatedBlockReasons(
  finalResponse: HookOutput,
  blockReasons: StopFinding[],
  reports?: StopReports,
  repeated?: Set<string>
): void {
  const selected = selectStopAction(blockReasons)
  if (!selected) return
  const reason = reports
    ? offerStopReport(selected.reason, selected.hook, repeated?.has(selected.hook))
    : selected.reason
  finalResponse.decision = "block"
  finalResponse.reason = reason
  finalResponse.systemMessage = reason
  if (selected.humanRequired) finalResponse.resolution = "human-required"
  log(`   result: selected next action from ${blockReasons.length} blocking finding(s)`)
}

/**
 * Process stop hook results by aggregating ALL blocking reasons into one
 * decision. All findings remain in execution diagnostics; the agent receives
 * one prioritized action and re-evaluates after completing it.
 *
 * `reports` waives the hooks this session has filed issues against. `repeated` names the hooks
 * that already blocked it a short while ago.
 *
 * Exported for unit tests.
 */
export function processAggregatedStopResults(
  results: Array<{ execution: HookExecution; parsed: Record<string, any> | null }>,
  executions: HookExecution[],
  finalResponse: HookOutput,
  _hookEventName: string,
  { reports, repeated }: { reports?: StopReports; repeated?: Set<string> } = {}
): void {
  const blockReasons: StopFinding[] = []
  const advisories: StopFinding[] = []
  const reproduced: StopFinding[] = []

  for (const { execution, parsed: resp } of results) {
    executions.push(execution)
    const reported = processSingleStopResult(execution, resp, blockReasons, advisories, reports)
    if (reported) reproduced.push(reported)
  }

  if (blockReasons.length) {
    applyAggregatedBlockReasons(finalResponse, blockReasons, reports, repeated)
  } else if (reports?.size) {
    finalResponse.systemMessage = reportedStopMessage(reports, selectStopAction(reproduced)?.reason)
  } else {
    const advisory = selectStopAction(advisories)
    if (advisory) finalResponse.systemMessage = advisory.reason
  }
}

/**
 * ignoreMcpTools silences advisory hooks for mcp__* tools, but stateful hooks
 * (e.g. the TaskList sync sentinel for the swiz MCP task tools) must still run.
 */
function isIgnoredMcpTool(payload: Record<string, any>): boolean {
  return (
    String(payload.tool_name ?? "").startsWith("mcp__") &&
    payload._effectiveSettings?.ignoreMcpTools !== false
  )
}

async function checkPostToolUseSkillSkip(ctx: HookStrategyContext): Promise<{
  shortCircuit?: Record<string, any>
  updatedCtx?: HookStrategyContext
  codexPostTool?: { dispatchId?: string }
}> {
  if (ctx.canonicalEvent !== "postToolUse") return {}
  let payload: Record<string, any> = {}
  try {
    payload = JSON.parse(ctx.enrichedPayloadStr)
  } catch {}
  const codexPostTool =
    ctx.agentId === "codex" ? { dispatchId: payload._swizDispatchId } : undefined
  const ignoredMcpTool = isIgnoredMcpTool(payload)
  if (ignoredMcpTool || (await shouldSkipPostToolUseHooks(payload, ctx.cwd))) {
    const sideEffectGroups = keepSideEffectPostToolGroups(ctx.filteredGroups)
    log(
      `   postToolUse: ${ignoredMcpTool ? "ignoreMcpTools" : "skill recently active"} — skipping advisory hooks` +
        (sideEffectGroups.length > 0
          ? ` (keeping ${sideEffectGroups.length} side-effect group(s))`
          : "")
    )
    if (sideEffectGroups.length === 0) {
      const response: Record<string, any> = {}
      await injectDeadlinePayloadContext(
        response,
        ctx.canonicalEvent,
        ctx.hookEventName,
        ctx.enrichedPayloadStr
      )
      coerceDispatchAgentEnvelopeInPlace(
        response,
        ctx.canonicalEvent,
        ctx.hookEventName,
        ctx.agentId
      )
      return { shortCircuit: response }
    }
    return { updatedCtx: { ...ctx, filteredGroups: sideEffectGroups }, codexPostTool }
  }
  return { codexPostTool }
}

async function checkOnSessionStopShortCircuit(
  ctx: HookStrategyContext
): Promise<Record<string, any> | null> {
  if (ctx.canonicalEvent !== "stop") return null
  const shortCircuited = await tryOnSessionStopDelivery(ctx.enrichedPayloadStr)
  if (!shortCircuited) return null

  const response: Record<string, any> = {}
  normalizeStopDispatchResponseInPlace(response, ctx.hookEventName)
  coerceDispatchAgentEnvelopeInPlace(response, ctx.canonicalEvent, ctx.hookEventName, ctx.agentId)
  return response
}

async function finalizeStopBlock(
  response: Record<string, any>,
  enrichedPayloadStr: string
): Promise<void> {
  // Selection is deterministic; a language model must not reorder or weaken it.
  if (response.resolution === "human-required") return
  await tryAutoSteerStopBlock(response, enrichedPayloadStr)
}

export class BlockingStrategy implements HookExecutionStrategy {
  async execute(ctx: HookStrategyContext): Promise<Record<string, any>> {
    const isStop = isStopLikeDispatchEvent(ctx.canonicalEvent)

    const postTool = await checkPostToolUseSkillSkip(ctx)
    if (postTool.shortCircuit) return postTool.shortCircuit
    if (postTool.updatedCtx) ctx = postTool.updatedCtx

    const onSessionStop = await checkOnSessionStopShortCircuit(ctx)
    if (onSessionStop) return onSessionStop

    const finalResponse: Record<string, any> = {}

    const run = () =>
      runStrategyPipeline(ctx, {
        // Stop events: don't abort on first block — let all hooks race fairly
        // within the collection window so slower hooks get a chance to respond.
        onResult: isStop
          ? undefined
          : (result, abort) => {
              if (result.parsed && isBlock(result.parsed)) abort()
            },
        collectionTimeoutMs: isStop ? STOP_COLLECTION_TIMEOUT_MS : undefined,
        processResults: async (results, executions) => {
          if (isStop) {
            const blocking = results
              .filter(({ parsed }) => parsed && isBlock(parsed))
              .map(({ execution }) => execution.file)
            const payload = JSON.parse(ctx.enrichedPayloadStr)
            const [reports, repeated] = await Promise.all([
              readStopReports(payload, ctx.agentId, blocking),
              repeatedStopHooks(payload, blocking),
            ])
            processAggregatedStopResults(results, executions, finalResponse, ctx.hookEventName, {
              reports,
              repeated,
            })
          } else {
            processBlockingResults(
              results,
              executions,
              finalResponse,
              ctx.hookEventName,
              postTool.codexPostTool
            )
          }

          if (!isBlock(finalResponse)) {
            log(`   result: all passed`)
          }
          return finalResponse
        },
      })

    const response = isStop
      ? await withStopFocus(JSON.parse(ctx.enrichedPayloadStr), run)
      : await run()
    if (ctx.canonicalEvent === "stop" && isBlock(response)) {
      await finalizeStopBlock(response, ctx.enrichedPayloadStr)
    }

    return response
  }
}
