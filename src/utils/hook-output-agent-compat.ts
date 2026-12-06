import { detectCurrentAgentFromEnv } from "../agent-paths.ts"
import { type AgentDef, getAgent, translateToolNamesInText } from "../agents.ts"
import { tildifyHome } from "../home.ts"
import { hookEventNameRejectsHookSpecificOutput } from "./hook-specific-output.ts"

type HookOutputLike = Record<string, any>

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined
}

function appendAdditionalContext(hookSpecificOutput: HookOutputLike, context: string): void {
  const existing = nonEmptyString(hookSpecificOutput.additionalContext)
  if (!existing) hookSpecificOutput.additionalContext = context
  else if (!existing.includes(context)) {
    hookSpecificOutput.additionalContext = `${existing}\n\n${context}`
  }
}

function removeEmptyHookSpecificOutput(output: HookOutputLike): void {
  const hookSpecificOutput = output.hookSpecificOutput
  if (!isPlainObject(hookSpecificOutput)) return
  const keys = Object.keys(hookSpecificOutput)
  if (keys.length === 0 || (keys.length === 1 && keys[0] === "hookEventName")) {
    delete output.hookSpecificOutput
  }
}

function codexDenyReason(output: HookOutputLike, specific: HookOutputLike): string {
  return (
    nonEmptyString(specific.permissionDecisionReason) ??
    nonEmptyString(output.reason) ??
    nonEmptyString(output.systemMessage) ??
    (output.suppressOutput === true && specific.permissionDecisionReason === ""
      ? ""
      : "Blocked by Swiz hook.")
  )
}

function sanitizeCodexHookOutput(output: HookOutputLike): HookOutputLike {
  const cloned = structuredClone(output) as HookOutputLike

  delete cloned.suppressOutput

  const hookSpecificOutput = cloned.hookSpecificOutput
  if (!isPlainObject(hookSpecificOutput)) return cloned

  /** Codex delivers additionalContext to the model; systemMessage is only a UI warning.
   * https://learn.chatgpt.com/docs/hooks#posttooluse
   * Preserve the envelope and formatting, including executable command examples.
   */

  // Advisory dispatch output states no decision (#963); its hint notice reads like an allow reason.
  const decision = hookSpecificOutput.permissionDecision
  if (decision === "allow" || decision === undefined) {
    const reason = nonEmptyString(hookSpecificOutput.permissionDecisionReason)
    if (reason) appendAdditionalContext(hookSpecificOutput, reason)

    // Codex requires an explicit allow for updatedInput. Advice without a rewrite
    // must remain undecided so it cannot override the caller's permission mode.
    const rewrite = hookSpecificOutput.updatedInput ?? hookSpecificOutput.modifiedInput
    if (decision === "allow" && isPlainObject(rewrite)) {
      hookSpecificOutput.updatedInput = rewrite
    } else {
      delete hookSpecificOutput.permissionDecision
    }
    delete hookSpecificOutput.permissionDecisionReason
  } else if (decision === "deny") {
    const reason = codexDenyReason(output, hookSpecificOutput)

    hookSpecificOutput.permissionDecisionReason = reason
    cloned.decision = "block"
    cloned.reason = reason
  }

  removeEmptyHookSpecificOutput(cloned)

  return cloned
}

/** Agent-visible free-text fields that may embed canonical tool names. */
const TOOL_NAME_TEXT_FIELDS = ["reason", "systemMessage", "stopReason"] as const
const NESTED_TOOL_NAME_TEXT_FIELDS = ["additionalContext", "permissionDecisionReason"] as const

function canSkipToolNameTranslation(agent: AgentDef | undefined): boolean {
  if (!agent || agent.id === "claude") return true
  return Object.keys(agent.toolAliases).length === 0 && !agent.taskToolAliases
}

function translateToolNameField(value: unknown, agent: AgentDef): string | null {
  if (typeof value !== "string" || !value) return null
  const translated = translateToolNamesInText(value, agent)
  return translated !== value ? translated : null
}

function translateNestedToolNames(
  hookSpecificOutput: unknown,
  agent: AgentDef,
  onTranslate: (field: (typeof NESTED_TOOL_NAME_TEXT_FIELDS)[number], value: string) => void
): void {
  if (!isPlainObject(hookSpecificOutput)) return
  for (const field of NESTED_TOOL_NAME_TEXT_FIELDS) {
    const translated = translateToolNameField(hookSpecificOutput[field], agent)
    if (translated !== null) onTranslate(field, translated)
  }
}

/**
 * Rewrite canonical tool names (Bash/Edit/TaskCreate…) in agent-visible text
 * fields to the agent's own tool names, so no foreign tool name leaks to the
 * agent. No-op for Claude (canonical === Claude names) and alias-less agents;
 * returns the original reference unchanged when nothing is translated so callers
 * relying on identity (e.g. Claude pass-through) keep working.
 */
function translateHookOutputToolNames<T extends HookOutputLike>(
  output: T,
  agent: AgentDef | undefined
): T {
  if (canSkipToolNameTranslation(agent)) return output

  let result: HookOutputLike | null = null
  const ensureClone = (): HookOutputLike => (result ??= structuredClone(output))

  for (const field of TOOL_NAME_TEXT_FIELDS) {
    const translated = translateToolNameField(output[field], agent!)
    if (translated !== null) ensureClone()[field] = translated
  }

  translateNestedToolNames(output.hookSpecificOutput, agent!, (field, translated) => {
    ensureClone().hookSpecificOutput[field] = translated
  })

  return (result ?? output) as T
}

/**
 * Redact the absolute home directory to `~` in agent-visible text fields, so
 * swiz-emitted context/reasons never leak the user's home path. Applies to every
 * agent. Clones on first change and returns the original reference when nothing
 * is redacted, preserving identity for callers that rely on it.
 */
/** Return the redacted form of a field value, or null when unchanged/non-string. */
function redactedHomeField(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null
  const redacted = tildifyHome(value)
  return redacted !== value ? redacted : null
}

function redactHomePathsInOutput<T extends HookOutputLike>(output: T): T {
  let result: HookOutputLike | null = null
  const ensureClone = (): HookOutputLike => (result ??= structuredClone(output))

  for (const field of TOOL_NAME_TEXT_FIELDS) {
    const redacted = redactedHomeField(output[field])
    if (redacted !== null) ensureClone()[field] = redacted
  }

  const hookSpecificOutput = output.hookSpecificOutput
  if (isPlainObject(hookSpecificOutput)) {
    for (const field of NESTED_TOOL_NAME_TEXT_FIELDS) {
      const redacted = redactedHomeField(hookSpecificOutput[field])
      if (redacted !== null) ensureClone().hookSpecificOutput[field] = redacted
    }
  }

  return (result ?? output) as T
}

/**
 * On the compact events Claude rejects the whole response with
 * `Hook JSON output validation failed — (root): Invalid input` when it carries
 * `hookSpecificOutput`, so its `additionalContext` never reaches the model. Fold that context
 * into `systemMessage` — which every event accepts — and drop the envelope.
 */
function stripUnsupportedHookSpecificOutput<T extends HookOutputLike>(output: T): T {
  const hookSpecificOutput = output.hookSpecificOutput
  if (!isPlainObject(hookSpecificOutput)) return output
  if (!hookEventNameRejectsHookSpecificOutput(hookSpecificOutput.hookEventName)) return output

  const cloned = structuredClone(output) as HookOutputLike
  const additionalContext = nonEmptyString(hookSpecificOutput.additionalContext)
  if (additionalContext && !nonEmptyString(cloned.systemMessage)) {
    cloned.systemMessage = additionalContext
  }
  delete cloned.hookSpecificOutput
  return cloned as T
}

/**
 * Claude shows `permissionDecisionReason` only on a deny. Advisory output states no decision
 * (#963), so its hint notice has no reader: drop it, and the envelope if nothing else remains.
 */
function stripAdvisoryNotice<T extends HookOutputLike>(output: T): T {
  const hookSpecificOutput = output.hookSpecificOutput
  if (!isPlainObject(hookSpecificOutput)) return output
  if (hookSpecificOutput.permissionDecision !== undefined) return output
  if (hookSpecificOutput.permissionDecisionReason === undefined) return output

  const cloned = structuredClone(output) as HookOutputLike
  delete cloned.hookSpecificOutput.permissionDecisionReason
  removeEmptyHookSpecificOutput(cloned)
  return cloned as T
}

export function sanitizeHookOutputForAgent<T extends HookOutputLike>(
  output: T,
  agentId: string | null | undefined
): T {
  const base = agentId === "codex" ? (sanitizeCodexHookOutput(output) as T) : output
  const agent = agentId ? getAgent(agentId) : undefined
  const gated =
    agentId === "claude" || !agentId
      ? stripUnsupportedHookSpecificOutput(stripAdvisoryNotice(base))
      : base
  return redactHomePathsInOutput(translateHookOutputToolNames(gated, agent))
}

export function sanitizeHookOutputForCurrentAgent<T extends HookOutputLike>(output: T): T {
  return sanitizeHookOutputForAgent(output, detectCurrentAgentFromEnv()?.id)
}
