import { merge } from "lodash-es"
import { hookOutputSchema } from "../schemas.ts"
import { isFileEditTool } from "../tool-matchers.ts"
import { getHookSpecificOutput, hsoPreToolUseAdvisory } from "../utils/hook-specific-output.ts"
import { appendDenialReportGuidance } from "./denial-report-guidance.ts"
import { extractAllowReason, extractContext, type HookExecution, isDeny, log } from "./engine.ts"
import {
  type HookExecutionStrategy,
  type HookStrategyContext,
  runStrategyPipeline,
} from "./strategy-base.ts"

/**
 * PreToolUse strategy: short-circuits on first deny; merges advisory context from
 * the other hooks into advisory context. Explicit approval requests and input
 * rewrites survive aggregation, with deny taking precedence over ask over rewrite.
 */
type PreToolResult = "deny" | "ask" | "hint" | "pass"
type PreToolHookResult = { execution: HookExecution; parsed: Record<string, any> | null }

const MODE_HINT_RE = new RegExp(
  "^(?:continue|stay|remain|keep going|proceed|carry on|move on|press on)\\s+" +
    "(?:in|with)\\s+(.+?)(?:\\s+mode)?(?:\\.|:|$)",
  "i"
)

function normalizedHintKey(text: string): string {
  return text.trim().replace(/\s+/g, " ")
}

function uniqueNonEmpty(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const item of items) {
    const key = normalizedHintKey(item)
    if (!key || seen.has(key)) continue
    seen.add(key)
    unique.push(item)
  }
  return unique
}

function modeHintLabel(hint: string): string | null {
  const match = hint.match(MODE_HINT_RE)
  if (!match?.[1]) return null
  return match[1]
    .replace(/\s+enabled$/i, "")
    .replace(/\s+mode$/i, "")
    .trim()
}

export function preparePreToolHints(
  hints: readonly string[],
  contexts: readonly string[]
): string[] {
  const contextKeys = new Set(contexts.map(normalizedHintKey).filter(Boolean))
  const uniqueHints = uniqueNonEmpty(hints).filter(
    (hint) => !contextKeys.has(normalizedHintKey(hint))
  )
  const modeLabels: string[] = []
  const nonModeHints: string[] = []

  for (const hint of uniqueHints) {
    const label = modeHintLabel(hint)
    if (label) {
      modeLabels.push(label)
    } else {
      nonModeHints.push(hint)
    }
  }

  if (modeLabels.length < 3) return uniqueHints

  return [...nonModeHints, `Active guardrails: ${uniqueNonEmpty(modeLabels).join("; ")}.`]
}

/** Advice from a hook that allowed the call or stated no decision (context-only output). */
function classifyAllowHint(
  resp: Record<string, any>,
  execution: HookExecution,
  hints: string[],
  contexts: string[]
): boolean {
  const decision = getHookSpecificOutput(resp)?.permissionDecision
  const reason = extractAllowReason(resp)
  const context = extractContext(resp)
  if ((decision !== "allow" && decision !== undefined) || (!reason && !context)) return false
  execution.status = "allow-with-reason"
  if (reason) hints.push(reason)
  if (context) contexts.push(context)
  log(`   ~ ${execution.file} (hint: ${(reason ?? context ?? "").slice(0, 100)})`)
  return true
}

/** Deny reason from any of the shapes hooks use for PreToolUse denials. */
function extractDenyReason(resp: Record<string, any>): string | null {
  const hso = getHookSpecificOutput(resp)
  const candidates = [
    hso?.permissionDecisionReason,
    resp.reason,
    resp.stopReason,
    resp.systemMessage,
    hso?.additionalContext,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
  }
  return null
}

function hasTopLevelReason(resp: Record<string, any>): boolean {
  return typeof resp.reason === "string" && !!resp.reason.trim()
}

function hasCanonicalDenyReason(hso: Record<string, any> | undefined, reason: string): boolean {
  return hso?.permissionDecision === "deny" && hso.permissionDecisionReason === reason
}

/**
 * Ensure every accepted PreToolUse deny shape has an agent-visible reason.
 * Existing reasons remain byte-for-byte unchanged; only incomplete legacy or
 * external outputs receive the deterministic hook-naming fallback.
 */
export function normalizePreToolDenyReason(
  resp: Record<string, any>,
  hookFile: string
): string | null {
  if (!isDeny(resp)) return null

  const hso = getHookSpecificOutput(resp)
  const existing = extractDenyReason(resp)
  const reason =
    existing ??
    `Blocked by ${hookFile}. The hook supplied no retry guidance; resolve this hook's requirement before retrying.`

  if (!existing) {
    resp.reason = reason
    resp.systemMessage = reason
    if (hso?.permissionDecision === "deny") hso.permissionDecisionReason = reason
  } else if (!hasTopLevelReason(resp) && !hasCanonicalDenyReason(hso, reason)) {
    resp.reason = reason
  }

  return reason
}

/**
 * How file-edit denies are softened for the current call:
 * - "skill-active": ordinary edit gates become advisory to avoid blocking the skill.
 * - "edit-protected": skill-enforcement gates also keep their mandates.
 * Both modes keep the denies of ALWAYS_DENYING_HOOKS.
 */
export type FileEditDenyDowngrade = "skill-active" | "edit-protected" | null

/** Hooks that enforce "a skill must be invoked for this pattern" — their denies
 * survive the edit-protected downgrade so skill mandates keep working. */
const SKILL_GATE_HOOK_RE = /skill|update-memory/

export function isSkillGateHook(hookFile: string): boolean {
  return SKILL_GATE_HOOK_RE.test(hookFile)
}

/**
 * Select the file-edit policy for the call. Per-hook exceptions are applied by
 * downgradesDeny when the results are collected.
 */
export async function resolveFileEditDenyDowngrade(
  payload: Record<string, any>,
  cwd: string
): Promise<FileEditDenyDowngrade> {
  const toolName = payload.tool_name ?? payload.toolName
  if (typeof toolName !== "string" || !isFileEditTool(toolName)) return null
  try {
    const { isAnySkillRecentlyActive } = await import("../skill-utils.ts")
    if (await isAnySkillRecentlyActive(payload, cwd)) return "skill-active"
  } catch {}
  return "edit-protected"
}

export async function shouldDowngradeFileEditDenies(
  payload: Record<string, any>,
  cwd: string
): Promise<boolean> {
  return (await resolveFileEditDenyDowngrade(payload, cwd)) === "skill-active"
}

/**
 * Fold hook results into hints/contexts, honouring the deny-downgrade mode.
 * Merges the first surviving deny into `finalResponse` and stops there.
 */
interface PreToolAccumulator {
  hints: string[]
  contexts: string[]
  downgradeMode: FileEditDenyDowngrade
  finalResponse: Record<string, any>
  firstDeny?: PreToolHookResult
  approvalReason?: string
  updatedInput?: Record<string, any>
}

function collectApprovalRequest(resp: Record<string, any>, acc: PreToolAccumulator): void {
  acc.approvalReason ??=
    extractDenyReason(resp) ?? "This action requires explicit approval before it can run."
  const context = extractContext(resp)
  if (context) acc.contexts.push(context)
}

function applyPreToolDirective(acc: PreToolAccumulator): void {
  let directive: Record<string, any>
  if (acc.approvalReason !== undefined) {
    directive = { permissionDecision: "ask", permissionDecisionReason: acc.approvalReason }
  } else if (acc.updatedInput !== undefined) {
    directive = { permissionDecision: "allow", updatedInput: acc.updatedInput }
  } else return
  acc.finalResponse.hookSpecificOutput = {
    ...acc.finalResponse.hookSpecificOutput,
    hookEventName: "PreToolUse",
    ...directive,
  }
}

/** Keep the last complete rewrite in manifest order, never deep-merge separate argument objects. */
function collectInputRewrite(resp: Record<string, any> | null, acc: PreToolAccumulator): void {
  const specific = resp && getHookSpecificOutput(resp)
  if (specific?.permissionDecision !== "allow") return
  const input = specific.updatedInput ?? specific.modifiedInput
  if (input && typeof input === "object" && !Array.isArray(input)) {
    acc.updatedInput = structuredClone(input)
  }
}

/**
 * Hooks whose file-edit denies always hold. A script can pass its generated output to a native
 * edit instead of writing it directly, and a project copied to a temp folder can be edited there.
 */
const ALWAYS_DENYING_HOOKS = new Set([
  "pretooluse-claude-temp-folder",
  "pretooluse-scripted-source-edits",
])

function downgradesDeny(mode: FileEditDenyDowngrade, hookFile: string): boolean {
  if (ALWAYS_DENYING_HOOKS.has(hookFile)) return false
  if (mode === "skill-active") return true
  if (mode === "edit-protected") return !isSkillGateHook(hookFile)
  return false
}

/** Mandate footer that `preToolUseDeny` appends; meaningless once the call was allowed. */
const DENY_MANDATE_FOOTER_RE =
  /\n*You must act on this now\. Do not try to stop again without completing the required action\.\s*$/

/**
 * Reword a deny that was downgraded, so it cannot claim a block that did not happen.
 *
 * A downgraded deny is pushed into advisory context verbatim, and deny copy is written to
 * prevent: it opens `BLOCKED:` and closes with a mandate to act before doing anything else.
 * Presented after the tool was allowed, that text asserts something false — the agent is told
 * its edit was refused while the edit is already on disk. Reported from another session as three
 * occurrences, caught only because an unrelated assertion did not add up.
 *
 * The downgrade itself is deliberate (see `resolveFileEditDenyDowngrade` — edit gates firing
 * mid-skill create catch-22s). Only the wording is wrong, so only the wording is changed.
 */
export function softenDowngradedDenyReason(reason: string): string {
  const withoutMandate = reason.replace(DENY_MANDATE_FOOTER_RE, "")
  const withoutBlocked = withoutMandate.replace(/^\s*BLOCKED:\s*/, "")
  return `ADVISORY (this call was allowed to proceed): ${withoutBlocked.trimStart()}`
}

function preparePreToolResult(
  result: PreToolHookResult,
  firstDeny: PreToolHookResult | undefined
): "record-only" | "evaluate" {
  const { execution, parsed: resp } = result
  if (execution.status === "skipped" || execution.status === "aborted") return "record-only"
  if (resp) normalizePreToolDenyReason(resp, execution.file)
  // A cancelled earlier hook can deny too. Keep its execution record, while
  // preserving the guard whose denial actually triggered cancellation.
  if (resp && isDeny(resp) && firstDeny && result !== firstDeny) {
    execution.status = "deny"
    return "record-only"
  }
  return "evaluate"
}

export function collectPreToolResults(
  results: PreToolHookResult[],
  executions: HookExecution[],
  acc: PreToolAccumulator
): void {
  const { hints, contexts, downgradeMode, finalResponse } = acc
  for (const result of results) {
    const { execution, parsed: resp } = result
    if (preparePreToolResult(result, acc.firstDeny) === "record-only") {
      executions.push(execution)
      continue
    }
    if (resp && isDeny(resp) && downgradesDeny(downgradeMode, execution.file)) {
      execution.status = "allow-with-reason"
      const reason = extractDenyReason(resp)
      if (reason) contexts.push(softenDowngradedDenyReason(reason))
      log(`   ~ ${execution.file} (deny downgraded: ${downgradeMode}, file edit)`)
      executions.push(execution)
      continue
    }
    const classification = classifyPreToolResult(execution, resp, hints, contexts)
    executions.push(execution)
    if (classification === "deny") {
      merge(finalResponse, resp)
      appendDenialReportGuidance(finalResponse, execution.file)
      break
    }
    if (classification === "ask" && resp) collectApprovalRequest(resp, acc)
    else collectInputRewrite(resp, acc)
  }
}

function classifyPreToolResult(
  execution: HookExecution,
  resp: Record<string, any> | null,
  hints: string[],
  contexts: string[]
): PreToolResult {
  if (resp && isDeny(resp)) {
    execution.status = "deny"
    log(`   ✗ DENY from ${execution.file}`)
    return "deny"
  }
  if (resp && getHookSpecificOutput(resp)?.permissionDecision === "ask") {
    log(`   ~ APPROVAL requested by ${execution.file}`)
    return "ask"
  }
  if (resp && classifyAllowHint(resp, execution, hints, contexts)) return "hint"
  log(`   ✓ ${execution.file} (${resp ? "allow" : "no output"})`)
  return "pass"
}

/**
 * Merge advisory hook output without a permission decision: the user's permission mode decides
 * whether the call prompts (#963). Hints travel as the envelope's notice, which the agent-compat
 * layer renders per agent (see `hsoPreToolUseAdvisory`).
 */
function buildPreToolResponse(hints: string[], contexts: string[]): Record<string, any> {
  const cleanContexts = uniqueNonEmpty(contexts)
  const cleanHints = preparePreToolHints(hints, cleanContexts)

  if (cleanHints.length === 0 && cleanContexts.length === 0) {
    log(`   result: all passed`)
    return hookOutputSchema.parse({})
  }
  log(
    `   result: passed with ${cleanHints.length} hint(s)` +
      (cleanContexts.length > 0 ? ` and ${cleanContexts.length} context(s)` : "")
  )
  const context = cleanContexts.length > 0 ? cleanContexts.join("\n\n") : undefined
  return hookOutputSchema.parse({
    ...(context ? { systemMessage: context } : {}),
    hookSpecificOutput: hsoPreToolUseAdvisory({
      context,
      notice: cleanHints.length > 0 ? cleanHints.join("\n\n") : undefined,
    }),
  })
}

export class PreToolUseStrategy implements HookExecutionStrategy {
  async execute(ctx: HookStrategyContext): Promise<Record<string, any>> {
    const hints: string[] = []
    const contexts: string[] = []
    const finalResponse: Record<string, any> = {}

    let payload: Record<string, any> = {}
    try {
      payload = JSON.parse(ctx.enrichedPayloadStr)
    } catch {}
    const downgradeMode = await resolveFileEditDenyDowngrade(payload, ctx.cwd)
    let firstDeny: PreToolHookResult | undefined

    return runStrategyPipeline(ctx, {
      onResult: (result, abort) => {
        // For edits, collect all results before applying per-hook exceptions.
        if (!downgradeMode && result.parsed && isDeny(result.parsed)) {
          firstDeny ??= result
          abort()
        }
      },
      processResults: async (results, executions) => {
        const accumulator: PreToolAccumulator = {
          hints,
          contexts,
          downgradeMode,
          finalResponse,
          firstDeny,
        }
        collectPreToolResults(results, executions, accumulator)
        if (!isDeny(finalResponse)) {
          const response = buildPreToolResponse(
            hints,
            accumulator.approvalReason ? [...contexts, ...hints] : contexts
          )
          merge(finalResponse, response)
          applyPreToolDirective(accumulator)
        }
        return finalResponse
      },
    })
  }
}
