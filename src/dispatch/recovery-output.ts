/** Recovery responses are canonical too; convert them before writing native JSON. */
export async function formatRecoveryOutput(
  response: Record<string, any>,
  canonicalEvent: string,
  hookEventName: string,
  payload?: Record<string, any>,
  agentId?: string
): Promise<Record<string, any>> {
  // Keep the ordinary thin transport free of the schema and manifest graph.
  const [{ detectCurrentAgentFromHookPayload }, { parseValidatedAgentDispatchWireJson }] =
    await Promise.all([import("../agent-paths.ts"), import("./dispatch-zod-surfaces.ts")])
  return parseValidatedAgentDispatchWireJson(
    response,
    canonicalEvent,
    hookEventName,
    agentId ?? detectCurrentAgentFromHookPayload(payload)?.id
  )
}
