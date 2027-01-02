/** Identity hook recovery and shared pre/post signing receipts. */
import { GITHUB_IDENTITY_HOOK_TIMEOUT_SEC } from "./dispatch/timeouts.ts"
import type { SigningReceipt } from "./git-signing.ts"
import type { GitTransport } from "./github-git-transport.ts"
import {
  type GithubInvocation,
  identityHookApplies,
  type ReceiptInput,
} from "./github-hook-commands.ts"
import { GithubIdentityTimeout } from "./github-identity-probe.ts"
import { identityTimingSummary } from "./github-identity-timing.ts"
import { GithubNetworkError } from "./github-network.ts"
import { type HookOutput, hookSpecificOutputSchema, type JsonLike } from "./schemas.ts"
import { hsoPreToolUseAdvisory } from "./utils/hook-specific-output.ts"

export * from "./github-hook-commands.ts"

const receipts = new Map<string, { at: number; receipt: SigningReceipt }>()

function receiptKey(input: ReceiptInput): string {
  return JSON.stringify([input.session_id, input.tool_use_id, input.cwd, input.tool_input?.command])
}

export function rememberSigningReceipt(input: ReceiptInput, receipt: SigningReceipt): void {
  if (!input.tool_use_id || !input.session_id) return
  receipts.set(receiptKey(input), { at: Date.now(), receipt })
  if (receipts.size > 256) receipts.delete(receipts.keys().next().value!)
}

export function takeSigningReceipt(input: ReceiptInput): SigningReceipt | undefined {
  const key = receiptKey(input)
  const saved = receipts.get(key)
  receipts.delete(key)
  return saved && Date.now() - saved.at < 30 * 60_000 ? saved.receipt : undefined
}

export function singleGitTransport(targets: GithubInvocation[]): GitTransport | undefined {
  return targets.length === 1 ? targets[0]?.transport : undefined
}

function fetchRecovery(error: Error, transport: GitTransport): string {
  const retry =
    "Git fetch did not run. Retry the original fetch from this checkout when the selected account can be verified."
  if (
    error instanceof GithubIdentityTimeout &&
    error.remote &&
    transport.args.length === 1 &&
    transport.args[0] === "origin"
  ) {
    return `${retry} To use the timeout fallback, configure the confirmed GitHub login as credential.username for the exact HTTPS origin and use the repository's Swiz credential helper.`
  }
  return retry
}

export function identityRecovery(error: Error, transport?: GitTransport): string {
  if (error instanceof GithubNetworkError)
    return `${error.message} GitHub identity remains unverified.`
  const timing = identityTimingSummary()
  if (transport?.command === "fetch" && transport.offline)
    return [error.message, timing].filter(Boolean).join("\n")
  const recovery =
    transport?.command === "fetch"
      ? fetchRecovery(error, transport)
      : "Run swiz gh --identity to inspect the selected account; run swiz gh --check-signing for a longer signing check. Keep the intended Git email and use swiz gh for account-scoped GitHub commands. Do not disable signing or switch the global account to bypass this check."
  return [error.message, timing, recovery].filter(Boolean).join("\n")
}

export function identityHookSignal(signal?: AbortSignal): AbortSignal {
  // Leave 500ms for denial output and subprocess cleanup before the inline cap.
  return AbortSignal.any([
    AbortSignal.timeout(GITHUB_IDENTITY_HOOK_TIMEOUT_SEC * 1000 - 500),
    ...(signal ? [signal] : []),
  ])
}

export function commitDidNotComplete(response: JsonLike | undefined): boolean {
  if (typeof response === "string")
    return /\bnothing to commit\b|\bno changes added\b|\bexit code [1-9]\d*\b/i.test(response)
  if (!response || typeof response !== "object" || Array.isArray(response)) return false
  const code = response.exit_code ?? response.exitCode ?? response.code
  if (typeof code === "number") return code !== 0
  return Object.values(response).some(
    (value) => typeof value === "string" && commitDidNotComplete(value)
  )
}

/** An unfinished identity check fails open on timeout/unavailable with advisory context. */
export function unverifiedIdentityResponse(
  canonicalEvent: string,
  payloadStr: string,
  failure: "timeout" | "unavailable" = "timeout"
): HookOutput | null {
  if (!identityHookApplies(canonicalEvent, payloadStr)) return null
  const reason =
    failure === "unavailable"
      ? "The Swiz daemon is unavailable for GitHub identity verification; proceeding fail-open. Run swiz daemon status or verify with swiz gh --identity when available."
      : "GitHub identity verification timed out before the dispatch deadline; proceeding fail-open. Verify with swiz gh --identity when GitHub is available."
  return canonicalEvent === "preToolUse"
    ? {
        systemMessage: reason,
        suppressOutput: true,
        hookSpecificOutput: hsoPreToolUseAdvisory({ context: reason }),
      }
    : {
        systemMessage: reason,
        suppressOutput: true,
        hookSpecificOutput: hookSpecificOutputSchema.parse({
          hookEventName: "PostToolUse",
          additionalContext: reason,
        }),
      }
}
