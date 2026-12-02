import {
  detectGuardianReviewRequest,
  enrichPayloadWithGuardianReview,
  GIT_ADD_GUARDIAN_DENIAL_LIMIT,
  type GuardianReviewContext,
} from "./guardian-review.ts"
import { readJsonlTailText, splitJsonlLines } from "./utils/jsonl.ts"
import { gitSubcommandRe, stripQuotedShellStrings } from "./utils/shell-patterns.ts"

/** Escalations alone may inspect older receipts; ordinary tools keep the summary fast path. */
export const GUARDIAN_HISTORY_MAX_BYTES = 16 * 1024 * 1024
const GIT_ADD_RE = gitSubcommandRe("add\\b")

function hasEnoughHistory(context: GuardianReviewContext, countDenials: boolean): boolean {
  if (context.priorSandboxAttempt === "not-attempted") return false
  return (
    !countDenials ||
    context.priorSandboxAttempt === "succeeded" ||
    context.recentGitAddGuardianDenialCount >= GIT_ADD_GUARDIAN_DENIAL_LIMIT
  )
}

interface HistoryRequest {
  command: string
  transcriptPath: string
  countDenials: boolean
}

function historyRequest(payload: object, current: GuardianReviewContext): HistoryRequest | null {
  const toolInput = Reflect.get(payload, "tool_input")
  const command = toolInput?.command ?? toolInput?.cmd
  const transcriptPath = Reflect.get(payload, "transcript_path")
  if (typeof command !== "string" || typeof transcriptPath !== "string") return null
  const countDenials = GIT_ADD_RE.test(stripQuotedShellStrings(command))
  return hasEnoughHistory(current, countDenials) ? null : { command, transcriptPath, countDenials }
}

async function recoverHistory(
  request: HistoryRequest,
  current: GuardianReviewContext,
  signal?: AbortSignal
): Promise<GuardianReviewContext> {
  signal?.throwIfAborted()
  let recovered: GuardianReviewContext | null = null
  let sufficient = false
  const history = await readJsonlTailText(request.transcriptPath, {
    maxBytes: GUARDIAN_HISTORY_MAX_BYTES,
    isEnough(text) {
      signal?.throwIfAborted()
      recovered = detectGuardianReviewRequest(splitJsonlLines(text), request.command)
      sufficient = recovered !== null && hasEnoughHistory(recovered, request.countDenials)
      return sufficient
    },
  })
  signal?.throwIfAborted()
  if (!history || !recovered) return current

  /** A bounded suffix cannot prove that an older attempt or unresolved denial never existed. */
  return history.reachedStart || sufficient
    ? recovered
    : { ...current, priorSandboxAttempt: "unknown" }
}

/** Recover command-scoped receipts across compaction without widening other hook windows. */
export async function enrichPayloadWithGuardianHistory(
  payload: object,
  summary: { sessionLines?: string[] } | null,
  signal?: AbortSignal
): Promise<GuardianReviewContext | null> {
  const current = enrichPayloadWithGuardianReview(payload, summary)
  if (!current) return null
  const request = historyRequest(payload, current)
  if (!request) return current
  const context = await recoverHistory(request, current, signal)
  Reflect.set(payload, "_guardianReview", context)
  return context
}
