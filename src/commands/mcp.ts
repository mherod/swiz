import { createHash } from "node:crypto"
import { readFileSync, unlinkSync, utimesSync, watch, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { z } from "zod"
import { CHANNEL_DELIVERABLE_TRIGGERS } from "../auto-steer-store.ts"
import { boomerangInputFields } from "../boomerang.ts"
import { deadlineInputFields, taskDeadlineSchema } from "../deadlines/model.ts"
import { fileOwnershipInputSchema, fileOwnershipResultSchema } from "../file-ownership-tool.ts"
import {
  createMcpCwdResolver,
  type McpCwdSource,
  type McpRootsServer,
  type ResolvedMcpCwd,
  unresolvedMcpCwdMessage,
} from "../mcp-cwd.ts"
import {
  type McpToolInput,
  type McpToolName,
  type McpToolResult,
  mcpToolResultSchema,
  runMcpTool,
  type TaskUpdateToolInput,
} from "../mcp-tool-core.ts"
import { projectKeyFromCwd } from "../project-key.ts"
import { readSwizSettings } from "../settings.ts"
import { skillQueryInputSchema, skillQueryResultSchema } from "../skill-query.ts"
import {
  summarizeTasks,
  TASK_GOVERNANCE_HINTS,
  type TaskListSummary,
} from "../tasks/task-mcp-view.ts"
import {
  SWIZ_MCP_CHANNEL_DRAIN_INTERVAL_MS,
  swizMcpChannelHeartbeatPath,
  swizMcpChannelNotifyPath,
  swizMcpChannelStatusPath,
} from "../temp-paths.ts"
import type { Command } from "../types.ts"
import { messageFromUnknownError } from "../utils/hook-json-helpers.ts"
import { getDaemonPort } from "./daemon/daemon-admin.ts"

// Run swiz as a Model Context Protocol (MCP) stdio server.
//
// Four-way channel: inbound auto-steers drain onto the session as
// <channel source="swiz"> events, outbound `reply` messages land in a JSONL
// sink, permission prompts are relayed through a policy file, and the drain
// loop wakes via fs.watch instead of tight polling.
//
// The SDK is loaded lazily via dynamic import — top-level imports measurably
// slowed every swiz CLI invocation.
//
// stdout is reserved for the JSON-RPC stream; human output goes to stderr.

const SERVER_NAME = "swiz"
const SERVER_VERSION = "0.2.0"

const CHANNEL_INSTRUCTIONS = [
  'Events from swiz arrive as <channel source="swiz" trigger="..." session_id="...">.',
  'When trigger="next_turn" the content is an auto-steer: a directive from',
  "the swiz task system telling you what to do next (e.g. complete a",
  "specific task, push a commit, address a hook block). Read the content and",
  'act on it as if the user had just typed it. Triggers "after_commit" and',
  '"after_all_tasks_complete" forward post-action steers the same way.',
]

const BASE_INSTRUCTIONS = [
  "To send a message back through swiz (log, iMessage bridge, etc.) call the",
  '"reply" tool with { content, kind? }. No chat_id is required — swiz tags',
  "the entry with the project key automatically.",
  "When the user gives an explicit finish-by time, record it with Deadline (or a task's deadline field). Use your actual hook sessionId and agentId, an offset-qualified dueAt or durationMinutes, and a stable requestId. Share by explicit attach; never silently extend a deadline. Countdown context is advisory and only updates at tool boundaries.",
]

export function buildMcpInstructions(mcpChannels: boolean): string {
  const instructions = [...(mcpChannels ? CHANNEL_INSTRUCTIONS : []), ...BASE_INSTRUCTIONS].join(
    " "
  )
  return `${instructions}\n\n${TASK_GOVERNANCE_HINTS}`
}

type McpServerCapabilities = {
  experimental?: Record<string, Record<string, never>>
  tools: Record<string, never>
}

export function buildMcpCapabilities(mcpChannels: boolean): McpServerCapabilities {
  const capabilities: McpServerCapabilities = { tools: {} }
  if (mcpChannels) {
    capabilities.experimental = {
      "claude/channel": {},
      "claude/channel/permission": {},
    }
  }
  return capabilities
}

interface ChannelEvent {
  content: string
  meta?: Record<string, string>
}

/**
 * Generate a stable authentication token for this MCP session.
 * Includes server identity to prove this is from the official swiz server.
 */
function generateChannelAuthToken(projectKey: string, timestamp: number): string {
  const material = `${SERVER_NAME}:${SERVER_VERSION}:${projectKey}:${timestamp}`
  return createHash("sha256").update(material).digest("hex")
}

// Typed loosely because the SDK is only loaded at runtime via dynamic import
// and we don't want the type system to pull those modules at compile time
// from every call site that transitively reaches this file.
let activeServer: {
  server: { notification: (msg: { method: string; params: unknown }) => Promise<void> }
} | null = null

/**
 * Push a channel event into the connected Claude Code session.
 * Safe to call before the server is connected — the event is dropped and a
 * warning is written to stderr.
 */
export async function pushChannelEvent(event: ChannelEvent, projectKey: string): Promise<void> {
  if (activeServer === null) {
    process.stderr.write("swiz mcp: pushChannelEvent called before server was connected\n")
    return
  }
  const now = Date.now()
  const authToken = generateChannelAuthToken(projectKey, now)
  await activeServer.server.notification({
    method: "notifications/claude/channel",
    params: {
      content: event.content,
      channel: {
        uri: `mcp://swiz/${projectKey}`,
        server: SERVER_NAME,
        version: SERVER_VERSION,
        auth_token: authToken,
        timestamp: now,
      },
      meta: event.meta ?? {},
    },
  })
}

// ─── Auto-steer drain loop ──────────────────────────────────────────────────

// Safety fallback only — the fast path is fs.watch on the notify sentinel.
// Keep this loose so we don't hammer SQLite when nothing is enqueued.
// Channel-deliverable triggers are defined centrally in auto-steer-store.ts.

interface McpChannelRuntimeStatus {
  projectKey: string
  cwd: string
  /** Where `cwd` came from: MCP roots, the process cwd, or neither (the "/" fallback). */
  cwdSource: McpCwdSource
  pid: number
  serverName: string
  serverVersion: string
  connected: boolean
  watcherState: "starting" | "active" | "error" | "unavailable" | "closed"
  startedAt: number
  updatedAt: number
  lastDrainStartedAt?: number
  lastDrainCompletedAt?: number
  lastDrainError?: string
  deliveredCount: number
}

function writeChannelStatus(status: McpChannelRuntimeStatus): void {
  const updated = { ...status, updatedAt: Date.now() }
  try {
    writeFileSync(swizMcpChannelStatusPath(status.projectKey), `${JSON.stringify(updated)}\n`)
  } catch {
    // status is diagnostic only; keep the MCP transport alive
  }
}

async function drainAutoSteersOnce(projectKey: string): Promise<number> {
  if (activeServer === null) return 0
  const { getAutoSteerStore } = await import("../auto-steer-store.ts")
  const { renderQueuedAutoSteerRequest } = await import("../utils/auto-steer-helpers.ts")
  const store = getAutoSteerStore()
  let delivered = 0
  for (const trigger of CHANNEL_DELIVERABLE_TRIGGERS) {
    while (true) {
      const req = store.consumeOneByProjectKey(projectKey, trigger)
      if (!req) break
      try {
        const message = await renderQueuedAutoSteerRequest(req.sessionId, req)
        await pushChannelEvent(
          {
            content: message,
            meta: {
              trigger: req.trigger,
              session_id: req.sessionId,
              created_at: String(req.createdAt),
            },
          },
          projectKey
        )
        delivered += 1
      } catch (err) {
        const message = messageFromUnknownError(err)
        process.stderr.write(`swiz mcp: failed to push auto-steer event: ${message}\n`)
        // Don't re-enqueue: the row is marked delivered. Move on.
        return delivered
      }
    }
  }
  return delivered
}

function refreshChannelHeartbeat(projectKey: string): void {
  const path = swizMcpChannelHeartbeatPath(projectKey)
  const now = new Date()
  try {
    utimesSync(path, now, now)
  } catch {
    try {
      writeFileSync(path, "")
    } catch {
      // heartbeat is advisory; swallow to keep the drain loop alive
    }
  }
}

function clearChannelHeartbeat(projectKey: string): void {
  try {
    unlinkSync(swizMcpChannelHeartbeatPath(projectKey))
  } catch {
    // already gone; nothing to do
  }
}

/**
 * Ensure the notify sentinel exists so `fs.watch` can bind to it. The path
 * must exist at watch time; we also recreate it if a consumer unlinks it.
 */
function ensureNotifyFile(projectKey: string): string {
  const path = swizMcpChannelNotifyPath(projectKey)
  try {
    writeFileSync(path, "", { flag: "a" })
  } catch {
    // best-effort; watch may fall back to poll
  }
  return path
}

function startAutoSteerDrainLoop(cwd: string, cwdSource: McpCwdSource): () => void {
  const projectKey = projectKeyFromCwd(cwd)
  let stopped = false
  let draining = false
  let pending = false
  const startedAt = Date.now()
  const status: McpChannelRuntimeStatus = {
    projectKey,
    cwd,
    cwdSource,
    pid: process.pid,
    serverName: SERVER_NAME,
    serverVersion: SERVER_VERSION,
    connected: activeServer !== null,
    watcherState: "starting",
    startedAt,
    updatedAt: startedAt,
    deliveredCount: 0,
  }

  refreshChannelHeartbeat(projectKey)
  writeChannelStatus(status)

  const drain = async (): Promise<void> => {
    if (stopped) return
    if (draining) {
      pending = true
      return
    }
    draining = true
    try {
      refreshChannelHeartbeat(projectKey)
      status.connected = activeServer !== null
      status.lastDrainStartedAt = Date.now()
      status.lastDrainError = undefined
      writeChannelStatus(status)
      status.deliveredCount += await drainAutoSteersOnce(projectKey)
      status.lastDrainCompletedAt = Date.now()
      writeChannelStatus(status)
    } catch (err) {
      const message = messageFromUnknownError(err)
      status.lastDrainError = message
      writeChannelStatus(status)
      process.stderr.write(`swiz mcp: auto-steer drain error: ${message}\n`)
    } finally {
      draining = false
      if (pending && !stopped) {
        pending = false
        void drain()
      }
    }
  }

  // Fast path: watch the notify sentinel for any mtime bump.
  const notifyPath = ensureNotifyFile(projectKey)
  let watcher: ReturnType<typeof watch> | null = null
  try {
    watcher = watch(notifyPath, { persistent: false }, () => void drain())
    status.watcherState = "active"
    writeChannelStatus(status)
    watcher.on("error", (err) => {
      status.watcherState = "error"
      status.lastDrainError = String(err)
      writeChannelStatus(status)
      process.stderr.write(`swiz mcp: notify watch error: ${String(err)}\n`)
    })
  } catch (err) {
    status.watcherState = "unavailable"
    status.lastDrainError = String(err)
    writeChannelStatus(status)
    process.stderr.write(`swiz mcp: notify watch failed to start: ${String(err)}\n`)
  }

  // Safety fallback poll — catches any missed notify (rename, nfs, etc.).
  const timer = setInterval(() => void drain(), SWIZ_MCP_CHANNEL_DRAIN_INTERVAL_MS)
  timer.unref?.()

  // Kick once at startup so any messages queued before we connected are flushed.
  void drain()

  return () => {
    stopped = true
    status.connected = false
    status.watcherState = "closed"
    writeChannelStatus(status)
    clearInterval(timer)
    try {
      watcher?.close()
    } catch {
      // watcher already closed
    }
    clearChannelHeartbeat(projectKey)
  }
}

// ─── Permission relay ───────────────────────────────────────────────────────

interface PermissionRule {
  tool: string
  pattern?: string
  behavior: "allow" | "deny"
}

interface CompiledPermissionRule extends PermissionRule {
  patternRegex?: RegExp
}

const MAX_PERMISSION_PATTERN_LENGTH = 200

const INVALID_PATTERN_HINT =
  "permission-policy.json contains potentially unsafe regex patterns — unsupported constructs were rejected"

function isEscaped(text: string, index: number): boolean {
  let slashCount = 0
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (text[cursor] !== "\\") break
    slashCount += 1
  }
  return slashCount % 2 === 1
}

function skipCharClass(text: string, start: number): number {
  let index = start
  while (index < text.length) {
    const char = text[index]
    if (char === "]" && !isEscaped(text, index)) {
      return index
    }
    if (char === "\\" && index + 1 < text.length) {
      index += 1
    }
    index += 1
  }
  return index
}

function isQuantifierCharacter(char: string | undefined): boolean {
  return char === "*" || char === "+" || char === "?" || char === "{"
}

function hasQuantifier(text: string): boolean {
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === "[" && !isEscaped(text, index)) {
      index = skipCharClass(text, index + 1)
      continue
    }
    if (isQuantifierCharacter(char) && !isEscaped(text, index)) {
      return true
    }
    if (char === "\\" && index + 1 < text.length) {
      index += 1
    }
    index += 1
  }
  return false
}

function quantifiedGroupBody(pattern: string, start: number, closeIndex: number): string | null {
  let lookahead = closeIndex + 1
  while (/\s/.test(pattern[lookahead] ?? "")) lookahead += 1
  return isQuantifierCharacter(pattern[lookahead]) ? pattern.slice(start + 1, closeIndex) : null
}

function hasUnsafeNestedQuantifier(pattern: string): boolean {
  const stack: number[] = []
  let index = 0

  while (index < pattern.length) {
    const char = pattern[index]

    if (char === "\\" && index + 1 < pattern.length) {
      index += 2
      continue
    }

    if (char === "[") {
      index = skipCharClass(pattern, index + 1) + 1
      continue
    }

    if (char === "(") {
      stack.push(index)
      index += 1
      continue
    }

    if (char === ")") {
      const start = stack.pop()
      const body = start === undefined ? null : quantifiedGroupBody(pattern, start, index)
      if (body !== null && hasQuantifier(body)) return true
      index += 1
      continue
    }

    index += 1
  }

  return false
}

function validatePermissionPattern(pattern: string): boolean {
  if (pattern.length === 0) return false
  if (pattern.length > MAX_PERMISSION_PATTERN_LENGTH) return false
  if (hasUnsafeNestedQuantifier(pattern)) return false
  return true
}

function getErrorCode(err: unknown): string | null {
  if (typeof err !== "object" || err === null || !("code" in err)) return null
  const code = (err as { code?: unknown }).code
  return typeof code === "string" ? code : null
}

const PermissionRuleSchema = z.object({
  tool: z.string(),
  pattern: z.string().max(MAX_PERMISSION_PATTERN_LENGTH).optional(),
  behavior: z.enum(["allow", "deny"]),
})

const PermissionPolicySchema = z.object({
  rules: z.array(PermissionRuleSchema),
})

function loadPermissionPolicy(cwd: string): CompiledPermissionRule[] {
  const path = `${cwd}/.swiz/permission-policy.json`
  try {
    const raw = readFileSync(path, "utf8")
    let rawRules: unknown
    try {
      rawRules = JSON.parse(raw)
    } catch (err) {
      const message = messageFromUnknownError(err)
      process.stderr.write(
        `swiz mcp: failed to parse permission-policy.json at ${path}: ${message}\n`
      )
      return []
    }
    const parsed = PermissionPolicySchema.safeParse(rawRules)
    if (!parsed.success) {
      process.stderr.write(
        `swiz mcp: permission-policy.json schema invalid at ${path}: ${parsed.error.message}\n`
      )
      return []
    }

    const compiled: CompiledPermissionRule[] = []
    for (const rule of parsed.data.rules) {
      if (!rule.pattern) {
        compiled.push(rule)
        continue
      }
      if (!validatePermissionPattern(rule.pattern)) {
        process.stderr.write(
          `swiz mcp: permission-policy.json at ${path} skipped unsafe pattern "${rule.pattern}" in rule for ${rule.tool} — ${INVALID_PATTERN_HINT}\n`
        )
        continue
      }
      try {
        compiled.push({
          ...rule,
          patternRegex: new RegExp(rule.pattern),
        })
      } catch (err) {
        process.stderr.write(
          `swiz mcp: permission-policy.json at ${path} skipped unsafe pattern "${rule.pattern}" in rule for ${rule.tool} — ${INVALID_PATTERN_HINT}: ${messageFromUnknownError(err)}\n`
        )
      }
    }
    return compiled
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return []
    }
    process.stderr.write(
      `swiz mcp: permission-policy.json unavailable at ${path}: ${messageFromUnknownError(err)}\n`
    )
    return []
  }
}

function evaluatePermissionPolicy(
  rules: CompiledPermissionRule[],
  toolName: string,
  inputPreview: string
): "allow" | "deny" | null {
  for (const rule of rules) {
    if (rule.tool !== toolName && rule.tool !== "*") continue
    if (rule.pattern) {
      if (!rule.patternRegex) {
        continue
      }
      if (!rule.patternRegex.test(inputPreview)) continue
    }
    return rule.behavior
  }
  return null
}

export { evaluatePermissionPolicy, loadPermissionPolicy }

const PermissionRequestSchema = z.object({
  method: z.literal("notifications/claude/channel/permission_request"),
  params: z.object({
    request_id: z.string(),
    tool_name: z.string(),
    description: z.string(),
    input_preview: z.string(),
  }),
})

type McpLowLevelServer = McpRootsServer & {
  notification: (msg: { method: string; params: unknown }) => Promise<void>
  setNotificationHandler: (
    schema: unknown,
    handler: (req: {
      params: { request_id: string; tool_name: string; input_preview: string }
    }) => Promise<void>
  ) => void
  oninitialized?: () => void
}

function registerPermissionRelay(lowLevel: McpLowLevelServer, cwd: ToolCwd): void {
  lowLevel.setNotificationHandler(PermissionRequestSchema, async ({ params }) => {
    const rules = loadPermissionPolicy((await cwdForTool(cwd)) ?? process.cwd())
    const verdict = evaluatePermissionPolicy(rules, params.tool_name, params.input_preview)
    if (verdict === null) {
      process.stderr.write(
        `swiz mcp: permission ${params.request_id} ${params.tool_name} — no matching rule, deferring to local dialog\n`
      )
      return
    }
    process.stderr.write(
      `swiz mcp: permission ${params.request_id} ${params.tool_name} → ${verdict}\n`
    )
    try {
      await lowLevel.notification({
        method: "notifications/claude/channel/permission",
        params: { request_id: params.request_id, behavior: verdict },
      })
    } catch (err) {
      const message = messageFromUnknownError(err)
      process.stderr.write(`swiz mcp: failed to emit permission verdict: ${message}\n`)
    }
  })
}

// ─── Daemon-first tool execution ────────────────────────────────────────────
// Mirrors dispatch.ts: this stdio server is a long-lived process bound to the
// agent session, so code loaded at its start goes stale across commits. Tool
// calls forward to the daemon (restarted on every commit by lefthook) and fall
// back to in-process execution only when the daemon is unavailable. A backoff
// avoids burning the timeout budget on every call while the daemon is down.

const MCP_TOOL_DAEMON_TIMEOUT_MS = 5_000
const MCP_TOOL_BACKOFF_MS = 30_000
/**
 * Lefthook restarts the daemon on every commit (~2.5 s). A call landing in that window used to
 * fail over straight to in-process code and then stay there for the whole backoff, so a session
 * whose stdio server predates a store-layout change read an empty queue for 30 s after each
 * commit (#926). One delayed retry rides out the restart instead.
 */
const MCP_TOOL_RESTART_RETRY_MS = 3_000
let lastMcpDaemonFailureAt = 0

/** When this stdio server loaded its code; in-process fallback runs that snapshot. */
const MCP_CODE_LOADED_AT_MS = Date.now()

interface McpFallbackOptions {
  restartRetryMs: number
  codeLoadedAtMs: number
  /** Commit time (ms) of the checkout's HEAD, or null when it cannot be read. */
  checkoutHeadCommitMs: () => Promise<number | null>
}

const defaultFallbackOptions: McpFallbackOptions = {
  restartRetryMs: MCP_TOOL_RESTART_RETRY_MS,
  codeLoadedAtMs: MCP_CODE_LOADED_AT_MS,
  checkoutHeadCommitMs: readCheckoutHeadCommitMs,
}
let fallbackOptions = defaultFallbackOptions

/** Exported for testing — reset backoff state between test cases. */
export function resetMcpToolDaemonBackoff(): void {
  lastMcpDaemonFailureAt = 0
}

/** Exported for testing — override retry timing and code-staleness inputs; `null` restores defaults. */
export function setMcpFallbackOptionsForTest(options: Partial<McpFallbackOptions> | null): void {
  fallbackOptions = options ? { ...defaultFallbackOptions, ...options } : defaultFallbackOptions
}

async function readCheckoutHeadCommitMs(): Promise<number | null> {
  try {
    const proc = Bun.spawn(["git", "log", "-1", "--format=%ct"], {
      cwd: dirname(Bun.main),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited
    const seconds = Number.parseInt(out.trim(), 10)
    return proc.exitCode === 0 && Number.isFinite(seconds) ? seconds * 1000 : null
  } catch {
    return null
  }
}

const TASK_TOOLS = new Set<McpToolName>(["TaskCreate", "TaskUpdate", "TaskList"])

/**
 * An in-process fallback runs the code this server loaded at start. When the checkout has
 * committed since, that code may read a store layout that has since migrated and report an empty
 * queue with the data intact (#926), so the answer must say where it came from.
 */
async function annotateStaleFallback(
  tool: McpToolName,
  result: McpToolResult
): Promise<McpToolResult> {
  if (!TASK_TOOLS.has(tool)) return result
  const headMs = await fallbackOptions.checkoutHeadCommitMs()
  if (headMs === null || headMs <= fallbackOptions.codeLoadedAtMs) return result
  const warning =
    "⚠️ The swiz daemon was unavailable, so this answer came from the MCP server's in-process " +
    "fallback, whose code predates the latest commit in the swiz checkout. Task state may be " +
    "missing or stale here; retry once the daemon is back, or restart the MCP server."
  return { ...result, content: [{ type: "text", text: warning }, ...result.content] }
}

async function tryDaemonMcpTool(
  tool: McpToolName,
  input: McpToolInput,
  cwd: string
): Promise<McpToolResult | null> {
  if (process.env.SWIZ_NO_DAEMON === "1") return null
  if (lastMcpDaemonFailureAt > 0 && Date.now() - lastMcpDaemonFailureAt < MCP_TOOL_BACKOFF_MS) {
    return null
  }
  const first = await requestDaemonMcpTool(tool, input, cwd)
  // Unreachable is the restart signature; an answered-but-rejected request is not retried. Only
  // task tools wait it out: their fallback reads a store layout that may have moved since this
  // server loaded, while other tools stay correct in-process and should not pay the delay.
  const second =
    first === "unreachable" && TASK_TOOLS.has(tool)
      ? await Bun.sleep(fallbackOptions.restartRetryMs).then(() =>
          requestDaemonMcpTool(tool, input, cwd)
        )
      : first
  if (second !== "unreachable") return second
  lastMcpDaemonFailureAt = Date.now()
  return null
}

async function requestDaemonMcpTool(
  tool: McpToolName,
  input: McpToolInput,
  cwd: string
): Promise<McpToolResult | null | "unreachable"> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), MCP_TOOL_DAEMON_TIMEOUT_MS)
  try {
    const resp = await fetch(`http://127.0.0.1:${getDaemonPort()}/mcp/tool`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool, input, cwd }),
      signal: controller.signal,
    })
    if (!resp.ok) {
      lastMcpDaemonFailureAt = Date.now()
      return null
    }
    const parsed = mcpToolResultSchema.safeParse(await resp.json())
    return parsed.success ? parsed.data : null
  } catch {
    return "unreachable"
  } finally {
    clearTimeout(timer)
  }
}

/** Run a tool daemon-first with in-process fallback. */
export async function executeMcpTool(
  tool: McpToolName,
  input: McpToolInput,
  cwd: string
): Promise<McpToolResult> {
  const viaDaemon = await tryDaemonMcpTool(tool, input, cwd)
  if (viaDaemon) return viaDaemon
  return annotateStaleFallback(tool, await runMcpTool(tool, input, cwd))
}

// Re-exported so existing consumers keep importing these from mcp.ts after the
// business logic moved into mcp-tool-core.ts for daemon sharing.
export { appendReplyToSink, readProjectTasksWithPrune } from "../mcp-tool-core.ts"

// ─── Server entry point ─────────────────────────────────────────────────────

type McpToolServer = {
  registerTool: (
    name: string,
    definition: Record<string, any>,
    handler: (input: any) => any
  ) => void
}

/** A fixed directory, or a resolver consulted per call once the client handshake has run. */
export type ToolCwd = string | (() => Promise<string | null>)

function cwdForTool(cwd: ToolCwd): Promise<string | null> {
  return typeof cwd === "string" ? Promise.resolve(cwd) : cwd()
}

/**
 * Task tools never run against the shared "-" store. Without a resolved directory the call
 * still goes to the daemon as "/", which recovers the caller's cwd from the PreToolUse hook
 * for the same call; with no daemon either, the tool is refused.
 */
export async function executeProjectTool(
  tool: McpToolName,
  input: McpToolInput,
  cwd: ToolCwd
): Promise<McpToolResult> {
  const resolved = await cwdForTool(cwd)
  if (resolved) return executeMcpTool(tool, input, resolved)
  const viaDaemon = await tryDaemonMcpTool(tool, input, "/")
  if (viaDaemon) return viaDaemon
  return { content: [{ type: "text", text: unresolvedMcpCwdMessage(tool) }], isError: true }
}

function registerReplyTool(server: McpToolServer, cwd: ToolCwd): void {
  server.registerTool(
    "reply",
    {
      title: "Reply through swiz",
      description:
        "Send a message back through the swiz channel. Appends to ~/.swiz/mcp-replies.jsonl. " +
        'Use `kind` to mark the intent (e.g. "note", "status", "imessage").',
      inputSchema: {
        content: z.string().describe("Message body"),
        kind: z.string().optional().describe('Reply kind, e.g. "note" or "status"'),
      },
    },
    async ({ content, kind }: { content: string; kind?: string }) =>
      executeMcpTool("reply", { content, kind }, (await cwdForTool(cwd)) ?? process.cwd())
  )
}

function registerTaskCreateTool(server: McpToolServer, cwd: ToolCwd): void {
  server.registerTool(
    "TaskCreate",
    {
      title: "Create a task",
      description:
        "Create a new task in the current session. Confirms the new task ID and returns the " +
        "in-progress and pending queue that follows it. " +
        "Tasks must have a non-compound subject (one verb/action per task). " +
        "Description should briefly explain what the task entails.",
      inputSchema: {
        subject: z.string().describe("Task subject in imperative form (e.g., 'Fix login bug')"),
        description: z.string().describe("Detailed description of what the task requires"),
        activeForm: z
          .string()
          .optional()
          .describe("Present continuous form for spinner display (e.g., 'Fixing login bug')"),
        deadline: taskDeadlineSchema
          .optional()
          .describe(
            "Optional finish-by time; shares the Deadline engine and survives task status changes."
          ),
      },
    },
    (input: { subject: string; description: string; activeForm?: string }) =>
      executeProjectTool("TaskCreate", { ...input }, cwd)
  )
}

function registerTaskUpdateTool(server: McpToolServer, cwd: ToolCwd): void {
  server.registerTool(
    "TaskUpdate",
    {
      title: "Update a task",
      description:
        "Update an existing task's status, subject, description, or dependencies. " +
        "Status transitions: pending → in_progress → completed. " +
        "Can also add/remove task blocking relationships. Confirms what changed and returns " +
        "the resulting in-progress and pending queue.",
      inputSchema: {
        taskId: z.string().describe("Task ID to update (e.g., 'S1234-1')"),
        status: z
          .enum(["pending", "in_progress", "completed", "cancelled"])
          .optional()
          .describe("New task status"),
        subject: z.string().optional().describe("Updated task subject"),
        description: z.string().optional().describe("Updated task description"),
        deadline: taskDeadlineSchema
          .optional()
          .describe(
            "Set or revise the task deadline in a separate call from other fields. Revisions require expectedRevision and reason. Use Deadline to cancel or complete a deadline."
          ),
        addBlocks: z
          .array(z.string())
          .optional()
          .describe("List of task IDs this task should block"),
        removeBlocks: z
          .array(z.string())
          .optional()
          .describe("List of task IDs to remove from blocks"),
        addBlockedBy: z
          .array(z.string())
          .optional()
          .describe("List of task IDs that should block this task"),
        removeBlockedBy: z
          .array(z.string())
          .optional()
          .describe("List of task IDs to remove from blockedBy"),
      },
    },
    (input: TaskUpdateToolInput) => executeProjectTool("TaskUpdate", { ...input }, cwd)
  )
}

// Re-exported for consumers that summarised task counts from this module before the
// rendering moved into task-mcp-view.ts.
export { summarizeTasks }
export type { TaskListSummary }

function registerTaskListTool(server: McpToolServer, cwd: ToolCwd): void {
  server.registerTool(
    "TaskList",
    {
      title: "List all tasks",
      description:
        "Show the current session's open work: in-progress and pending tasks with their IDs, " +
        "elapsed time and blockers, plus counts for completed and cancelled tasks. " +
        "Long lists are truncated with an explicit remainder count.",
      inputSchema: {},
    },
    () => executeProjectTool("TaskList", {}, cwd)
  )
}

export function registerSkillQueryTool(server: McpToolServer, cwd: ToolCwd): void {
  server.registerTool(
    "SkillQuery",
    {
      title: "Query skills",
      description:
        "Index, search, look up or read available skills using swiz skill discovery and precedence. " +
        "No arguments lists the first 50 skills; query filters names/descriptions; name reads a skill; " +
        "action=lookup returns metadata only. Reads preserve inline shell commands as text and never execute setup. " +
        "Results are scoped to this MCP server's project directory.",
      inputSchema: skillQueryInputSchema,
      outputSchema: { skillQuery: skillQueryResultSchema },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input: McpToolInput) =>
      executeMcpTool("SkillQuery", input, (await cwdForTool(cwd)) ?? process.cwd())
  )
}

export function registerFileOwnershipTool(server: McpToolServer, cwd: ToolCwd): void {
  server.registerTool(
    "FileOwnership",
    {
      title: "Coordinate session file ownership",
      description:
        "Coordinate work lanes in this project with list, claim, hold and release. " +
        "Claims are exclusive, expiring reservations; hold renews only your active leases. " +
        "File mutations require your actual sessionId and explicit file paths and are all-or-nothing. " +
        "Use release-branch with your sessionId and no paths to hand off your automatic branch lease. " +
        "Never pass another session's ID. No force takeover or peer release. " +
        "List includes recent edit evidence; releasing a lease does not erase uncommitted edits. " +
        "Use the same session ID as your editing hooks so the existing ownership checks recognise you.",
      inputSchema: fileOwnershipInputSchema,
      outputSchema: { summary: z.string(), fileOwnership: fileOwnershipResultSchema },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (input: McpToolInput) => executeProjectTool("FileOwnership", input, cwd)
  )
}

export function registerDeadlineTool(server: McpToolServer, cwd: ToolCwd): void {
  server.registerTool(
    "Deadline",
    {
      title: "Manage finish-by deadlines",
      description:
        "Set, inspect, revise, attach, detach, complete or cancel a persistent deadline. set requires label, completionCriteria and exactly one of dueAt or durationMinutes. Mutations require requestId; revise/complete/cancel require expectedRevision and reason. Attach by explicit deadlineId to share across sessions or worktrees. Use your actual hook sessionId and agentId. Extending after expiry preserves the miss. Advisory context appears before and after tools; it never blocks tools or automatically completes work.",
      inputSchema: deadlineInputFields,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input: McpToolInput) => executeProjectTool("Deadline", input, cwd)
  )
}

export function registerBoomerangTool(server: McpToolServer, cwd: ToolCwd): void {
  server.registerTool(
    "SwizBoomerang",
    {
      title: "Prepare a temporary LaunchAgent command or collect its result",
      description:
        "prepare returns a transparent swiz boomerang command for your native terminal tool; it does not execute or approve it. " +
        "Use the normal sandbox attempt and exact approved retry when justified; never bypass a platform or resource denial. " +
        "The macOS CLI runs a bounded same-user temporary LaunchAgent, captures output and exit status, then verifies unload. " +
        "collect reads its project-scoped receipt by requestId. Prefer offline installs or compatible ditto before an authorized explicit registry.",
      inputSchema: boomerangInputFields,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (input: McpToolInput) => executeProjectTool("SwizBoomerang", input, cwd)
  )
}

async function serve(): Promise<void> {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js")
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js")
  const { RootsListChangedNotificationSchema } = await import("@modelcontextprotocol/sdk/types.js")

  const processCwd = process.cwd()
  const settings = await readSwizSettings()
  const mcpChannels = settings.mcpChannels

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: buildMcpCapabilities(mcpChannels),
      instructions: buildMcpInstructions(mcpChannels),
    }
  )
  const lowLevel = (server as unknown as { server: McpLowLevelServer }).server
  const cwdResolver = createMcpCwdResolver(lowLevel, processCwd)
  const toolCwd = async (): Promise<string | null> => (await cwdResolver.current()).cwd

  registerReplyTool(server, toolCwd)

  registerTaskCreateTool(server, toolCwd)

  registerTaskUpdateTool(server, toolCwd)

  registerTaskListTool(server, toolCwd)

  registerSkillQueryTool(server, toolCwd)

  registerFileOwnershipTool(server, toolCwd)
  registerDeadlineTool(server, toolCwd)
  registerBoomerangTool(server, toolCwd)

  // Roots are known only after the client handshake, so the channel drain loop
  // (keyed by project) starts once the directory resolves and restarts when it moves.
  let stopDrain = (): void => {}
  let drainCwd: string | null = null
  const applyResolvedCwd = async (resolution: Promise<ResolvedMcpCwd>): Promise<void> => {
    const { cwd, source } = await resolution
    const roots = lowLevel.getClientCapabilities()?.roots ? "advertised" : "not advertised"
    process.stderr.write(
      `swiz mcp: project directory ${cwd ?? "unresolved"} (source: ${source}; client roots ${roots})\n`
    )
    const channelCwd = cwd ?? processCwd
    if (!mcpChannels || channelCwd === drainCwd) return
    stopDrain()
    drainCwd = channelCwd
    stopDrain = startAutoSteerDrainLoop(channelCwd, source)
  }
  lowLevel.oninitialized = () => void applyResolvedCwd(cwdResolver.refresh())
  lowLevel.setNotificationHandler(RootsListChangedNotificationSchema, () =>
    applyResolvedCwd(cwdResolver.refresh())
  )

  const transport = new StdioServerTransport()
  await server.connect(transport)
  activeServer = server as unknown as typeof activeServer

  if (mcpChannels) {
    try {
      registerPermissionRelay(lowLevel, toolCwd)
    } catch (err) {
      process.stderr.write(`swiz mcp: failed to register permission relay: ${String(err)}\n`)
    }
  }

  const enabledFeatures = mcpChannels
    ? "channel + permission + reply + task-tools + skill-query + file-ownership"
    : "reply + task-tools + skill-query + file-ownership"
  process.stderr.write(
    `swiz mcp server ready (${SERVER_NAME} ${SERVER_VERSION}) — ${enabledFeatures} enabled\n`
  )

  const cleanup = (): void => {
    stopDrain()
    activeServer = null
  }
  process.once("SIGINT", cleanup)
  process.once("SIGTERM", cleanup)
  process.once("beforeExit", cleanup)
}

export const mcpCommand: Command = {
  name: "mcp",
  description: "Run swiz as a Model Context Protocol (MCP) stdio server",
  usage: "swiz mcp",
  async run() {
    await serve()
  },
}
