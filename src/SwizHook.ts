/**
 * SwizHook — self-describing inline hook interface.
 *
 * A SwizHook is a self-contained hook object that carries its own dispatch
 * metadata (event, matcher, timeout, cooldown, requiredSettings) alongside a
 * typed run() function. Hooks defined this way can be registered directly in
 * the manifest and executed in-process — no subprocess spawn required.
 *
 * **No `process.exit` in `run()`:** return `preToolUseAllow` / `preToolUseDeny`,
 * `buildContextHookOutput`, etc. Subprocess-only helpers (`denyPreToolUse`,
 * `emitContext`, …) redirect via `SwizHookExit` during inline dispatch — prefer
 * explicit returns.
 *
 * ## Migration path
 * Existing file-based hooks continue to work unchanged via `FileHookDef`. New
 * hooks can adopt this format by implementing `SwizHook<TInput>` and registering
 * as `{ hook: instance }` in the manifest. The dispatcher executes both formats
 * using the same strategy pipeline.
 *
 * ## Event-specific aliases
 * Use the narrowed aliases (SwizFileEditHook, SwizShellHook, etc.) to get typed
 * run() inputs without manually specifying the generic parameter.
 */

import { ensureDispatchId } from "./dispatch/dispatch-id.ts"
import { stripInternalDispatchFields } from "./dispatch/dispatch-wire.ts"
import {
  shouldCaptureIncomingPayloads,
  writeIncomingDispatchCapture,
} from "./dispatch/incoming-capture.ts"
import { deferGithubAdviceHook } from "./github-advisories.ts"
import { isGithubIncidentError, withGithubIncidents } from "./github-incident.ts"
import { GithubNetworkError } from "./github-network.ts"
import { rephraseHookMessage } from "./hook-message-rephrasing.ts"
import {
  type FileEditHookInput,
  type HookOutput,
  hookOutputSchema,
  hookSpecificOutputSchema,
  type SessionHookInput,
  type ShellHookInput,
  type StopHookInput,
  type ToolHookInput,
} from "./schemas.ts"
import type { EffectiveSwizSettings } from "./settings"
import {
  extractHookSystemMessagePreview,
  hasNonEmptyHookOutput,
  isJsonLikeRecord,
  messageFromUnknownError,
} from "./utils/hook-json-helpers.ts"
import {
  hsoPreToolUseAllow,
  hsoPreToolUseAllowContextual,
  hsoPreToolUseDeny,
  hsoPreToolUseDenyTaskFile,
  type TaskFileDenyMeta,
} from "./utils/hook-specific-output.ts"

// ─── Standalone runner ──────────────────────────────────────────────────────

/** Options for `runSwizHookAsMain`. */
export interface RunSwizHookAsMainOptions {
  /**
   * Called when stdin JSON parsing fails. Return a fallback output object
   * to emit instead of crashing (e.g. a block-stop response).
   * When omitted, the process exits with code 1.
   */
  onStdinJsonError?: (err: unknown) => SwizHookOutput
}

async function handleSwizHookStdinParseError(
  err: unknown,
  hook: Pick<SwizHookMeta, "event" | "name">,
  options?: RunSwizHookAsMainOptions
): Promise<never> {
  if (options?.onStdinJsonError) {
    await emitHookOutputIfNonEmpty(hook, options.onStdinJsonError(err))
    process.exit(0)
  }
  process.stderr.write(`Hook error: ${messageFromUnknownError(err)}\n`)
  process.exit(1)
}

async function readSwizHookStdinRaw(): Promise<string> {
  return await new Response(Bun.stdin.stream()).text()
}

async function parseSwizHookStdin(
  raw: string,
  hook: Pick<SwizHook<Record<string, any>>, "event" | "name">,
  options?: RunSwizHookAsMainOptions
): Promise<Record<string, any>> {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isJsonLikeRecord(parsed)) {
      await captureStandaloneParseError(raw, hook)
      process.exit(0)
    }
    return parsed
  } catch (err) {
    await captureStandaloneParseError(raw, hook)
    return handleSwizHookStdinParseError(err, hook, options)
  }
}

async function captureStandaloneParseError(
  raw: string,
  hook: Pick<SwizHook<Record<string, any>>, "event" | "name">
): Promise<void> {
  if (!shouldCaptureIncomingPayloads()) return
  try {
    await writeIncomingDispatchCapture({
      canonicalEvent: hook.event,
      hookEventName: hook.name,
      parseError: true,
      payloadStr: raw,
      incomingBeforeNormalize: null,
      normalizedPayload: {},
    })
  } catch {
    // Capture is diagnostic and must not change the existing parse-error contract.
  }
}

/** Subprocess path: inject `_effectiveSettings` when the dispatcher did not. */
async function injectEffectiveSettingsIfMissing(input: Record<string, any>): Promise<void> {
  if (input._effectiveSettings) return
  try {
    const { getEffectiveSwizSettings, readSwizSettings, readProjectSettings } = await import(
      "./settings.ts"
    )
    const sessionId = typeof input.session_id === "string" ? input.session_id : null
    const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd()
    // Strict parse: do not inject defaults over a present-but-corrupt settings file —
    // hooks that fail-closed on parse errors must see missing _effectiveSettings.
    const [rawSettings, projectSettings] = await Promise.all([
      readSwizSettings({ strict: true }),
      readProjectSettings(cwd, { strict: true }).catch(() => null),
    ])
    input._effectiveSettings = getEffectiveSwizSettings(
      rawSettings,
      sessionId,
      projectSettings
    ) as unknown as Record<string, any>
  } catch {
    // Settings injection is best-effort; hooks that need settings will
    // check for their presence and exit early if missing.
  }
}

async function emitHookOutputIfNonEmpty(
  hook: Pick<SwizHookMeta, "event" | "name">,
  output: SwizHookOutput
): Promise<void> {
  if (!hasNonEmptyHookOutput(output)) return
  const { exitWithHookObject } = await import("./utils/hook-response.ts")
  const response = stripInternalDispatchFields(output)
  if (hook.event === "stop" || hook.event === "subagentStop") {
    const { readStopFinding, selectStopAction } = await import("./stop-actions.ts")
    const finding = readStopFinding(hook.name, output)
    if (finding.reason || finding.actions.length) {
      const { reason } = selectStopAction([finding])!
      if ("reason" in response) response.reason = reason
      if ("stopReason" in response) response.stopReason = reason
      response.systemMessage = reason
      // Stop agents reject hookSpecificOutput. Its advice is now in systemMessage.
      delete response.hookSpecificOutput
    }
  }
  exitWithHookObject(response, hook.event)
}

/** Report unavailable hosted context without granting permission to the command. */
function networkAdvisory(event: SwizHookMeta["event"], error: GithubNetworkError): SwizHookOutput {
  if (event === "preToolUse" || event === "postToolUse") {
    const wire = event === "preToolUse" ? "PreToolUse" : "PostToolUse"
    return buildContextHookOutput(wire, error.message, { rephrase: false })
  }
  return { systemMessage: error.message }
}

/** Fail open when a hook hits a GitHub API incident (timeout, outage, or shared cooldown). */
export async function runSwizHook<T>(
  hook: SwizHook<T>,
  input: T,
  context: SwizHookRunContext
): Promise<SwizHookOutput> {
  if (await deferGithubAdviceHook(hook.name, input)) return {}
  try {
    return await withGithubIncidents(() => hook.run(input, context))
  } catch (error) {
    if (error instanceof GithubNetworkError) return networkAdvisory(hook.event, error)
    if (!isGithubIncidentError(error)) throw error
    const reason = hook.githubCooldownReason?.(input)
    if (hook.event === "preToolUse" && reason)
      return preToolUseAllowWithContext("", reason, { rephrase: false })
    if (hook.event === "postToolUse" && reason)
      return buildContextHookOutput("PostToolUse", reason, { rephrase: false })
    return {}
  }
}

/**
 * Run a SwizHook as a standalone main script (file-based dispatch / manual testing).
 *
 * Reads JSON from stdin, injects `_effectiveSettings` if absent (the dispatcher
 * injects it for inline hooks, but subprocess invocations don't have it), calls
 * `hook.run()`, and writes any non-empty output to stdout.
 *
 * Usage in a hook file:
 * ```ts
 * if (import.meta.main) await runSwizHookAsMain(myHook)
 * ```
 */
/** Max compatibility wait for older in-flight auto-steer humanisation paths. */
const AUTO_STEER_FLUSH_CAP_MS = 2_500

/**
 * Await any compatibility auto-steer humanisation work, capped so a slow
 * provider never delays teardown. Current scheduling humanises before enqueue,
 * so this is normally a no-op.
 */
async function flushPendingAutoSteerHumanisation(): Promise<void> {
  try {
    const { flushAutoSteerHumanisation } = await import("./utils/auto-steer-helpers.ts")
    let timer: ReturnType<typeof setTimeout> | undefined
    const cap = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, AUTO_STEER_FLUSH_CAP_MS)
    })
    await Promise.race([flushAutoSteerHumanisation().finally(() => clearTimeout(timer)), cap])
  } catch {
    // best-effort only
  }
}

export async function runSwizHookAsMain(
  hook: SwizHook<Record<string, any>>,
  options?: RunSwizHookAsMainOptions
): Promise<void> {
  const raw = await readSwizHookStdinRaw()
  const input = await parseSwizHookStdin(raw, hook, options)
  ensureDispatchId(input)
  const incomingBeforeNormalize = structuredClone(input)
  // `_repositoryCapability` is trusted only after core dispatch enrichment.
  // Standalone stdin is agent-controlled, so force hooks through the canonical
  // repository fallback instead of accepting a forged capability.
  delete input._repositoryCapability
  await injectEffectiveSettingsIfMissing(input)
  if (shouldCaptureIncomingPayloads()) {
    await writeIncomingDispatchCapture({
      canonicalEvent: hook.event,
      hookEventName: hook.name,
      parseError: false,
      payloadStr: raw,
      incomingBeforeNormalize,
      normalizedPayload: structuredClone(input),
    })
  }
  const run = async () => {
    const output = await runSwizHook(hook, input, {
      timeoutMs: hook.timeout === undefined ? undefined : hook.timeout * 1000,
    })
    await emitHookOutputIfNonEmpty(hook, output)
  }
  if (hook.event === "stop" || hook.event === "subagentStop") {
    const { withStopFocus } = await import("./stop-focus.ts")
    await withStopFocus(input, run)
  } else {
    await run()
  }
  // The hook decision is already emitted above. Keep the old flush point for
  // compatibility with any external hook path that still tracks async rewrites.
  await flushPendingAutoSteerHumanisation()
  // Always exit explicitly: dynamic imports (settings.ts, hook-response.ts) may open
  // SQLite connections or file watchers that prevent natural process exit when
  // the hook returns {} (empty output, e.g. non-TS file passthrough).
  process.exit(0)
}

// ─── Output type ─────────────────────────────────────────────────────────────

/**
 * The return type of a hook's run() function.
 * Mirrors the JSON object that file-based hooks write to stdout.
 * An empty object (`{}`) is equivalent to "no output" — allow with no hint.
 */

// biome-ignore lint/complexity/noBannedTypes: Allow empty object
export type SwizHookOutput = HookOutput | {}

export interface HookMessageOptions {
  /** Preserve safety-critical wording exactly instead of applying voice variation. */
  rephrase?: boolean
}

function renderHookMessage(message: string, options?: HookMessageOptions): string {
  return options?.rephrase === false ? message : rephraseHookMessage(message)
}

/**
 * Build additionalContext / systemMessage payload for SessionStart, UserPromptSubmit,
 * PostToolUse, etc. Safe for manifest-linked inline hooks (no hook-utils import).
 */
export function buildContextHookOutput(
  eventName: string,
  context: string,
  options?: HookMessageOptions
): SwizHookOutput {
  const rephrasedContext = renderHookMessage(context, options)
  return hookOutputSchema.parse({
    systemMessage: rephrasedContext,
    suppressOutput: true,
    hookSpecificOutput: hookSpecificOutputSchema.parse({
      hookEventName: eventName,
      additionalContext: rephrasedContext,
    }),
  })
}

/** Build PostToolUse additional context without terminating an inline hook run. */
export function postToolUseAdditionalContext(context: string): SwizHookOutput {
  const rephrasedContext = rephraseHookMessage(context)
  return {
    systemMessage: rephrasedContext,
    suppressOutput: true,
    hookSpecificOutput: hookSpecificOutputSchema.parse({
      hookEventName: "PostToolUse",
      additionalContext: rephrasedContext,
    }),
  }
}

/**
 * Like `buildContextHookOutput` but with separate system-level directive and
 * informational context. Use when the hook has a concise actionable message
 * (systemMessage) that differs from the full status detail (additionalContext).
 * If systemMessage is empty/whitespace, it is omitted from the output.
 */
export function buildSplitContextHookOutput(
  eventName: string,
  additionalContext: string,
  systemMessage?: string,
  options?: HookMessageOptions
): SwizHookOutput {
  const rephrasedAdditionalContext = renderHookMessage(additionalContext, options)
  const rephrasedSystemMessage = systemMessage?.trim()
    ? renderHookMessage(systemMessage, options)
    : undefined
  return hookOutputSchema.parse({
    ...(rephrasedSystemMessage ? { systemMessage: rephrasedSystemMessage } : {}),
    suppressOutput: true,
    hookSpecificOutput: hookSpecificOutputSchema.parse({
      hookEventName: eventName,
      additionalContext: rephrasedAdditionalContext,
    }),
  })
}

// ─── PreToolUse output builders ─────────────────────────────────────────────
// Inline equivalents of the process.exit-based helpers in hook-utils.ts.
// These return output objects instead of terminating the process, making them
// safe for use in SwizHook.run() implementations.

/** Build a PreToolUse allow response for inline hooks. */
export function preToolUseAllow(reason = ""): SwizHookOutput {
  const rephrasedReason = reason ? rephraseHookMessage(reason) : reason
  const preview = extractHookSystemMessagePreview(rephrasedReason)
  return {
    suppressOutput: true,
    systemMessage: preview,
    hookSpecificOutput: hsoPreToolUseAllow(rephrasedReason),
  }
}

/** Build a PreToolUse allow response with advisory additional context. */
export function preToolUseAllowWithContext(
  reason: string,
  additionalContext: string,
  options?: HookMessageOptions
): SwizHookOutput {
  const rephrasedReason = reason ? renderHookMessage(reason, options) : ""
  const rephrasedContext = additionalContext ? renderHookMessage(additionalContext, options) : ""
  const effectiveReason = rephrasedReason || rephrasedContext
  return {
    suppressOutput: true,
    ...(rephrasedContext && { systemMessage: rephrasedContext }),
    hookSpecificOutput: hsoPreToolUseAllowContextual(
      effectiveReason || undefined,
      rephrasedContext || undefined
    ),
  }
}

/** Build a PreToolUse deny response for inline hooks. */
export function preToolUseDeny(reason: string): SwizHookOutput {
  return preToolUseDenyWithSystemMessage(
    reason,
    extractHookSystemMessagePreview(reason) || "Denied without reason"
  )
}

/** Build a task-file-access denial with structured telemetry metadata. */
export function preToolUseDenyTaskFileAccess(
  reason: string,
  meta: TaskFileDenyMeta = {}
): SwizHookOutput {
  const fullReason = `${reason}

You must act on this now. Do not try to stop again without completing the required action.`
  return hookOutputSchema.parse({
    suppressOutput: true,
    systemMessage: (extractHookSystemMessagePreview(reason) || "Denied without reason").trim(),
    hookSpecificOutput: hsoPreToolUseDenyTaskFile(fullReason, meta),
  })
}

/** Build a PreToolUse deny response with a distinct visible UI preview. */
export function preToolUseDenyWithSystemMessage(
  reason: string,
  systemMessage: string,
  options?: { requiresUserAction?: boolean }
): SwizHookOutput {
  const fullReason = options?.requiresUserAction
    ? reason
    : `${reason}

You must act on this now. Do not try to stop again without completing the required action.`

  return hookOutputSchema.parse({
    suppressOutput: true,
    systemMessage: systemMessage.trim() || "Denied without reason",
    hookSpecificOutput: hsoPreToolUseDeny(fullReason),
  })
}

// ─── Metadata ────────────────────────────────────────────────────────────────

/**
 * Dispatch metadata carried by every SwizHook instance.
 * These fields mirror the optional fields on `FileHookDef` so the dispatcher
 * treats both formats identically.
 */
export interface SwizHookMeta {
  /** Unique identifier used for logging and cooldown keying. */
  name: string
  /**
   * Canonical event this hook subscribes to.
   * Must match one of the events in the manifest (e.g. "preToolUse", "stop").
   */
  event: string
  /**
   * Optional pipe-delimited tool matcher (e.g. "Bash" or "Edit|Write").
   * When set, the hook only runs when the tool name matches.
   */
  matcher?: string
  /** Maximum seconds before the dispatcher considers this hook timed out. */
  timeout?: number
  /**
   * When true, the hook may run outside the synchronous fan-out (see `asyncMode`).
   * Has no effect unless the dispatcher treats the event as supporting async hooks.
   */
  async?: boolean
  /**
   * How the dispatcher schedules hooks with `async: true`.
   * - `"fire-and-forget"` (default): started alongside sync hooks; not awaited in CLI.
   *   In daemon context, file hooks run on the worker pool and are awaited before the
   *   dispatch completes; inline hooks are still awaited only when `daemonContext` is set.
   * - `"block-until-complete"`: runs in the sync hook pipeline and is fully awaited; output
   *   merges like a non-async hook (deny/block/context apply normally).
   */
  asyncMode?: "fire-and-forget" | "block-until-complete"
  /**
   * Minimum seconds between successive runs (scoped per hook name + cwd).
   * Behaviour controlled by `cooldownMode`.
   */
  cooldownSeconds?: number
  /**
   * Controls when the cooldown timer activates after a hook run.
   * - `"block-only"` (default): cooldown only activates on deny/block.
   * - `"always"`: cooldown activates after every run regardless of result.
   */
  cooldownMode?: "block-only" | "always"
  /**
   * What the cooldown sentinel is keyed by (issue #847).
   * - `"repo"` (default): hook name + cwd — one session tripping the guard
   *   suppresses it for every session in that checkout.
   * - `"session"`: hook name + cwd + session id — right for guards that shape
   *   one session's behaviour; a peer session keeps its own independent window.
   */
  cooldownScope?: "session" | "repo"
  /**
   * Optional environment-based skip condition (e.g. `"env:CI!=true"`).
   * Evaluated before run(); falsy conditions skip the hook entirely.
   */
  condition?: string
  /**
   * When set, hook only runs when the project matches at least one listed stack.
   * Supported: "bun", "node", "go", "python", "ruby", "rust", "java", "php"
   */
  stacks?: string[]
  /**
   * Settings keys that must all be truthy for this hook to run.
   * Evaluated by the dispatcher before calling run() — zero-cost fast path.
   */
  requiredSettings?: (keyof EffectiveSwizSettings)[]
  /**
   * When true, this hook is a non-agent/scheduled event (e.g. preCommit, commitMsg).
   * Skips agent eventMap validation and `swiz install`.
   */
  scheduled?: boolean
  /**
   * When true, the hook writes state that other hooks or gates read (sentinels,
   * stores, cooldowns another gate checks), so it keeps running while a skill
   * is active. PostToolUse hooks without it are skipped as advisory in that
   * window (see `keepSideEffectPostToolGroups`).
   */
  sideEffect?: boolean
  /** Keep targeted failure diagnostics active while a skill suppresses routine advice. */
  runDuringSkills?: boolean
}

// ─── Core interface ───────────────────────────────────────────────────────────

/** Execution limits supplied by the hook runner. */
export interface SwizHookRunContext {
  /** Cancellation from the dispatch or collection deadline. */
  signal?: AbortSignal
  /** Effective per-hook budget; hooks should reserve time for cleanup/output. */
  timeoutMs?: number
}

/**
 * A SwizHook bundles dispatch metadata with a typed run() implementation.
 *
 * @template TInput - The expected input type for run(). Defaults to the generic
 *   ToolHookInput envelope. Use event-specific aliases for narrower types.
 */
export interface SwizHook<TInput = ToolHookInput> extends SwizHookMeta {
  /** Explain deferred verification when a GitHub incident prevents a check. */
  githubCooldownReason?(input: TInput): string | undefined
  /**
   * Execute the hook logic.
   *
   * @param input - Parsed hook payload from stdin.
   * @returns A HookOutput object (or Promise thereof). Return `{}` to pass
   *   without a hint. Use `preToolUseDeny` / blocking shapes for denials. Do not call
   *   `process.exit` or rely on subprocess-only `hook-utils` helpers — return structured
   *   output so cooldowns and multi-hook dispatch work.
   */
  run(input: TInput, context?: SwizHookRunContext): SwizHookOutput | Promise<SwizHookOutput>
}

// ─── Event-specific aliases ───────────────────────────────────────────────────

/** PreToolUse / PostToolUse hook operating on file-edit tools (Edit, Write). */
export type SwizFileEditHook = SwizHook<FileEditHookInput>

/** PreToolUse / PostToolUse hook operating on shell tools (Bash). */
export type SwizShellHook = SwizHook<ShellHookInput>

/** PreToolUse / PostToolUse hook using the generic tool envelope. */
export type SwizToolHook = SwizHook<ToolHookInput>

/** Stop / SubagentStop hook. */
export type SwizStopHook = SwizHook<StopHookInput>

/** SessionStart / UserPromptSubmit / PreCompact hook. */
export type SwizSessionHook = SwizHook<SessionHookInput>
