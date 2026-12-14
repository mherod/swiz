const contextName =
  /^(?:PATH|HOME|TERM|COLORTERM|CLAUDECODE|CLAUDE_PROJECT_DIR|(?:SWIZ|ANTHROPIC|CURSOR|CODEX|GEMINI)_\w+)$/

/**
 * The dispatch payload carries session context. Proxy settings, CA paths and
 * broker metadata belong to the process making the request. Apply the same
 * selection when receiving a payload from a client that may be older than us.
 */
export function callerEnv(input: unknown): Record<string, string> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null
  const entries = Object.entries(input)
  const allowed = entries.filter(
    ([key, value]) =>
      contextName.test(key) &&
      !/^CODEX_NETWORK_PROXY(?:_|$)/i.test(key) &&
      typeof value === "string" &&
      !value.includes("\0")
  )
  return allowed.length === entries.length
    ? (input as Record<string, string>)
    : Object.fromEntries(allowed)
}
