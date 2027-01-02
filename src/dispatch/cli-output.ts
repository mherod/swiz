import { detectCurrentAgentFromHookPayload } from "../agent-paths.ts"
import { sanitizeHookOutputForAgent } from "../utils/hook-output-agent-compat.ts"
import {
  mergeDependencyGuidance,
  prepareDependencyGuidance,
} from "./dependency-guidance-fast-path.ts"
import { stripInternalDispatchFields } from "./dispatch-wire.ts"

/** Run in the daemon, or in the client when talking to a daemon without agent-v1 support. */
export async function finalizeAgentResponse(
  response: Record<string, any>,
  canonicalEvent: string,
  hookEventName: string,
  payload: Record<string, any>
): Promise<Record<string, any>> {
  const guidance = await prepareDependencyGuidance(canonicalEvent, hookEventName, payload)
  return formatDaemonResponse(
    mergeDependencyGuidance(response, guidance),
    canonicalEvent,
    hookEventName,
    detectCurrentAgentFromHookPayload(payload)?.id
  )
}

/** Older daemons may still send full reports. Recheck them after merging local guidance. */
export async function formatDaemonResponse(
  response: Record<string, any>,
  canonicalEvent: string,
  hookEventName: string,
  agentId?: string
): Promise<Record<string, any>> {
  const output = sanitizeHookOutputForAgent(response, agentId)
  if (agentId === "codex" && canonicalEvent === "postToolUse") {
    const { formatCodexHookOutput } = await import("./codex-output.ts")
    return formatCodexHookOutput(output, canonicalEvent, hookEventName)
  }
  if (canonicalEvent === "stop" || canonicalEvent === "subagentStop") {
    const { finalizeStopWireOutput } = await import("./dispatch-zod-surfaces.ts")
    return finalizeStopWireOutput(output, canonicalEvent, hookEventName, agentId)
  }
  return output
}

/** A CLI invocation owns stdout; dispatch execution never emits an envelope. */
let responseWritten = false

export function markDispatchResponseWritten(): void {
  responseWritten = true
}

export function resetDispatchResponseWriteState(): void {
  responseWritten = false
}

export function didWriteDispatchResponse(): boolean {
  return responseWritten
}

export function writeResponse(response: Record<string, any>): void {
  const agent = stripInternalDispatchFields(response)
  process.stdout.write(`${JSON.stringify(agent)}\n`)
  markDispatchResponseWritten()
}
