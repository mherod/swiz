/** Shared CLI and daemon diagnostics. Keep independent of the hook execution graph. */
import { AsyncLocalStorage } from "node:async_hooks"
import { appendFile } from "node:fs/promises"
import { debugLog } from "../debug.ts"
import { appendHookLog, type HookLogEntry } from "../hook-log.ts"
import { swizDispatchLogPath } from "../temp-paths.ts"
import { dispatchToolUseId } from "./dispatch-id.ts"

const LOG_PATH = swizDispatchLogPath()

/** Per-dispatch log buffer. When a dispatch is active, lines accumulate here
 *  and are flushed as a single appendFile at the end. Falls back to per-line
 *  writes when called outside a dispatch context (e.g. direct test calls). */
type GlobalWithLogBufferStorage = typeof globalThis & {
  __swizDispatchLogBufferStorage?: AsyncLocalStorage<string[]>
}

function getLogBufferStorage(): AsyncLocalStorage<string[]> {
  const globalStorage = globalThis as GlobalWithLogBufferStorage
  globalStorage.__swizDispatchLogBufferStorage ??= new AsyncLocalStorage<string[]>()
  return globalStorage.__swizDispatchLogBufferStorage
}

/** A client may exit immediately after a timeout, before buffered output is flushed. */
export function appendDispatchLogLine(msg: string): Promise<void> {
  return appendFile(LOG_PATH, `${msg}\n`).catch(() => {})
}

export function log(msg: string): void {
  const buffer = getLogBufferStorage().getStore()
  if (buffer) {
    buffer.push(`${msg}\n`)
  } else {
    void appendDispatchLogLine(msg)
  }
  debugLog(msg)
}

/**
 * Run `fn` inside a per-dispatch log buffer context.
 * All `log()` calls within `fn` (including nested async work that inherits
 * the async context) are accumulated and flushed as a single `appendFile`
 * when `fn` resolves or rejects — regardless of early returns or exceptions.
 */
export async function withLogBuffer<T>(fn: () => Promise<T>): Promise<T> {
  const buffer: string[] = []
  return getLogBufferStorage().run(buffer, async () => {
    try {
      return await fn()
    } finally {
      if (buffer.length > 0) {
        appendFile(LOG_PATH, buffer.join("")).catch(() => {})
      }
    }
  })
}

export interface DispatchTiming {
  canonicalEvent: string
  hookEventName: string
  sessionId?: string
  cwd: string
  toolName?: string
  dispatchId?: string
  toolUseId?: string
  t0: number
  stdinMs: number
  prepareMs: number
}

export function dispatchTiming(
  canonicalEvent: string,
  hookEventName: string,
  payload: Record<string, any>,
  times: Pick<DispatchTiming, "t0" | "stdinMs" | "prepareMs">
): DispatchTiming {
  return {
    canonicalEvent,
    hookEventName,
    sessionId: typeof payload.session_id === "string" ? payload.session_id : undefined,
    cwd: payload.cwd,
    toolName: payload.tool_name ?? payload.toolName,
    dispatchId: payload._swizDispatchId,
    toolUseId: dispatchToolUseId(payload),
    ...times,
  }
}

interface CliTimingInfo extends DispatchTiming {
  totalMs: number
  daemonMs: number
  localMs?: number
  route: "daemon" | "local"
}

export function appendCliTimingLog(info: CliTimingInfo): Promise<void> {
  const entry: HookLogEntry = {
    ts: new Date().toISOString(),
    event: info.canonicalEvent,
    hookEventName: info.hookEventName,
    hook: `cli:${info.route}`,
    status: "ok",
    durationMs: info.totalMs,
    exitCode: null,
    kind: "dispatch",
    sessionId: info.sessionId,
    cwd: info.cwd,
    toolName: info.toolName,
    dispatchId: info.dispatchId,
    toolUseId: info.toolUseId,
    stdoutSnippet: [
      `stdin: ${info.stdinMs}ms`,
      `prepare: ${info.prepareMs}ms`,
      `daemon: ${info.daemonMs}ms (${info.route === "daemon" ? "forwarded" : "fallback"})`,
      info.localMs !== undefined ? `local: ${info.localMs}ms` : null,
      `total: ${info.totalMs}ms`,
    ]
      .filter(Boolean)
      .join(", "),
  }
  return appendHookLog(entry)
}
