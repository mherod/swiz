import { statSync } from "node:fs"
import { resolve } from "node:path"
import { z } from "zod"
import { resolveSessionEditPath } from "../session-edit-identity.ts"
import { canonicalClaimPath, disownVersion } from "../session-file-claims.ts"
import { toolResultBlockSchema } from "../transcript-schemas.ts"
import { streamJsonlLines, tryParseJsonLine } from "./jsonl.ts"
import type { SessionFileOwnership } from "./session-file-ownership.ts"

/** Recover corrections from clients that predate the persistent ledger. */
export async function readDisownedPaths(
  transcriptPath: string | undefined,
  cwd: string,
  sessionId?: string,
  requireTimestamp?: ReadonlySet<string>
): Promise<Set<string>> {
  const disowned = new Set<string>()
  if (!transcriptPath) return disowned
  const pending = new Map<string, string[]>()
  const remember = (path: string, { type, timestamp }: Receipt) => {
    // An undated receipt may predate our edit. Codex validates dated receipts in codexPaths.
    if (requireTimestamp?.has(path)) {
      if (!timestamp) return
      if (type === "user" && !matchesReceipt(path, Date.parse(timestamp), [])) return
    }
    disowned.add(path)
  }
  try {
    let linesRead = 0
    for await (const line of streamJsonlLines(transcriptPath)) {
      if (++linesRead % 64 === 0) await Bun.sleep(0)
      const response = pending.size > 0 && line.includes("tool_result")
      if (!response && !(line.includes("FileOwnership") && line.includes("disown"))) continue
      collectDisownPaths(remember, pending, line, cwd, sessionId)
    }
  } catch {
    return new Set<string>()
  }
  return disowned
}

const selection = z.object({
  action: z.literal("disown"),
  sessionId: z.string().min(1),
  paths: z.array(z.string().min(1)).min(1).max(100),
})
const claudeCall = z.object({
  type: z.literal("tool_use"),
  id: z.string().min(1),
  name: z.enum(["mcp__swiz__FileOwnership", "FileOwnership"]),
  input: selection,
})
const transcriptEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("assistant"), message: z.object({ content: z.array(z.unknown()) }) }),
  z.object({
    type: z.literal("user"),
    timestamp: z.string().optional(),
    message: z.object({ content: z.array(z.unknown()) }),
  }),
  z.object({
    type: z.literal("event_msg"),
    timestamp: z.string().optional(),
    payload: z.unknown(),
  }),
])
type Receipt = Exclude<z.infer<typeof transcriptEvent>, { type: "assistant" }>
const codexReceipt = z.object({
  type: z.literal("item_completed"),
  thread_id: z.string().min(1),
  item: z.object({
    type: z.literal("McpToolCall"),
    server: z.literal("swiz"),
    tool: z.literal("FileOwnership"),
    status: z.literal("completed"),
    arguments: selection,
    result: z.object({
      isError: z.literal(false).optional(),
      structuredContent: z.object({
        fileOwnership: z.object({
          action: z.literal("disown"),
          ok: z.literal(true),
          sessionId: z.string(),
          cwd: z.string(),
          nonexistentPaths: z.array(z.string()).optional(),
        }),
      }),
    }),
  }),
})

function rememberCalls(content: unknown[], pending: Map<string, string[]>, sessionId?: string) {
  for (const block of content) {
    const call = claudeCall.safeParse(block)
    if (!call.success) continue
    const { id, input } = call.data
    if (!sessionId || input.sessionId === sessionId) pending.set(id, input.paths)
  }
}

/** The request alone cannot distinguish an accepted correction from a rejection. */
function acceptedPaths(content: unknown[], pending: Map<string, string[]>): string[] {
  const paths: string[] = []
  for (const block of content) {
    const result = toolResultBlockSchema.safeParse(block)
    if (!result.success || !result.data.tool_use_id) continue
    const id = result.data.tool_use_id
    if (!result.data.is_error) paths.push(...(pending.get(id) ?? []))
    pending.delete(id)
  }
  return paths
}

/** Compare writes and replacements at the millisecond precision of the edit ledger. */
export function fileRevisionTime(path: string): number | undefined {
  const file = statSync(path, { throwIfNoEntry: false })
  return file && Math.floor(Math.max(file.mtimeMs, file.ctimeMs))
}

/** Older Codex receipts have no version. Reject replacements and later edits
 * even when an external editor or shell command bypassed the edit ledger. */
function matchesReceipt(path: string, acceptedAt: number, missing: readonly string[]): boolean {
  const changedAt = fileRevisionTime(path)
  if (changedAt === undefined) return missing.includes(path)
  return !missing.includes(path) && changedAt <= acceptedAt
}

/** A quoted tool call or the source of a Codex exec is not a receipt. */
function codexPaths(
  record: { payload: unknown; timestamp?: string },
  cwd: string,
  sessionId?: string
): string[] {
  const receipt = codexReceipt.safeParse(record.payload)
  if (!receipt.success) return []
  const { item, thread_id: thread } = receipt.data
  const result = item.result.structuredContent.fileOwnership
  if (sessionId && thread !== sessionId) return []
  if (item.arguments.sessionId !== thread || result.sessionId !== thread) return []
  if (canonicalClaimPath(cwd) !== canonicalClaimPath(result.cwd)) return []
  if (record.timestamp === undefined) return item.arguments.paths
  const acceptedAt = Date.parse(record.timestamp)
  return item.arguments.paths.filter((path) => {
    const local = resolveSessionEditPath(cwd, path)
    return local && matchesReceipt(local, acceptedAt, result.nonexistentPaths ?? [])
  })
}

function collectDisownPaths(
  remember: (path: string, receipt: Receipt) => void,
  pending: Map<string, string[]>,
  line: string,
  cwd: string,
  sessionId?: string
) {
  const parsed = transcriptEvent.safeParse(tryParseJsonLine(line))
  if (!parsed.success) return
  const record = parsed.data
  if (record.type === "assistant") {
    rememberCalls(record.message.content, pending, sessionId)
    return
  }
  try {
    const selected =
      record.type === "user"
        ? acceptedPaths(record.message.content, pending)
        : codexPaths(record, cwd, sessionId)
    for (const path of selected) {
      const local = resolveSessionEditPath(cwd, path)
      if (local) remember(local, record)
    }
  } catch {
    // An inaccessible historical path cannot establish a correction.
  }
}

interface ApplyDisownsOptions {
  gitRoot: string
  disowned: ReadonlySet<string>
  versions?: ReadonlyMap<string, string>
  /** Lists the files inside an untracked directory entry such as `newdir/`. */
  expandDirectory?: (dir: string) => Promise<string[]>
}

async function isDisowned(file: string, options: ApplyDisownsOptions): Promise<boolean> {
  if (!file.endsWith("/")) {
    try {
      const path = canonicalClaimPath(resolve(options.gitRoot, file))
      // A stale ledger entry must also invalidate the original transcript receipt.
      const version = options.versions?.get(path)
      return version === undefined ? options.disowned.has(path) : version === disownVersion(path)
    } catch {
      return false
    }
  }
  const files = (await options.expandDirectory?.(file)) ?? []
  if (files.length === 0) return false
  for (const child of files) if (!(await isDisowned(child, options))) return false
  return true
}

/**
 * Keep disowns distinct from live peers. A peer hold would suppress a commit
 * for genuinely owned work elsewhere in the checkout. Edits and leases win.
 */
export async function applyDisowns(
  ownership: SessionFileOwnership,
  options: ApplyDisownsOptions
): Promise<SessionFileOwnership> {
  if ((!options.disowned.size && !options.versions?.size) || !ownership.unattributed.length)
    return ownership
  const unattributed: string[] = []
  const disowned: string[] = []
  for (const file of ownership.unattributed) {
    if (await isDisowned(file, options)) disowned.push(file)
    else unattributed.push(file)
  }
  if (disowned.length === 0) return ownership
  return {
    ...ownership,
    disowned,
    unattributed,
  }
}
