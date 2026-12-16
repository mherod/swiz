import { appendPayloadToJsonl, shouldCaptureIncomingPayloads } from "./incoming-capture.ts"

/** The preflight can return before daemon logging. Record its result without copying
 * command text, paths from argv, environment, stdout, or stderr. A full disk must
 * never turn a denial into a logging error. */
export async function recordDiskDecision(
  source: string,
  result: "pass" | "deny" | "disabled",
  payload: Record<string, unknown>
): Promise<void> {
  if (!shouldCaptureIncomingPayloads()) return
  const { session_id, tool_use_id, tool_call_id, _agent, _swizDispatchId } = payload
  await appendPayloadToJsonl("diskSpace", {
    session_id,
    tool_use_id,
    tool_call_id,
    _agent,
    _swizDispatchId,
    trigger: `${source}:${result}`,
  }).catch(() => {})
}
