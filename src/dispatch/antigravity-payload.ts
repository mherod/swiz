import { AntigravityToolCallSchema } from "agent-hook-schemas/antigravity"
import { normalizeAntigravityToolInput } from "../antigravity-tools.ts"

/** Preserve protojson metadata while exposing canonical tool fields. */
export function normalizeAntigravityTool(payload: Record<string, any>): void {
  normalizeToolCall(payload)
  const input = payload.tool_input
  if (input && typeof input === "object" && !Array.isArray(input)) {
    payload.tool_input = normalizeAntigravityToolInput(payload.tool_name, input)
  }
}

function normalizeToolCall(payload: Record<string, any>): void {
  const tool = AntigravityToolCallSchema.safeParse(payload.toolCall)
  if (tool.success && !payload.tool_name && !payload.tool_input) {
    payload.tool_name = tool.data.name
    payload.tool_input = { ...tool.data.args }
    if (payload.tool_use_id === undefined && typeof tool.data.id === "string")
      payload.tool_use_id = tool.data.id
  }
}
