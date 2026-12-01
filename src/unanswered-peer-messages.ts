/**
 * Which peer sessions are still owed a reply.
 *
 * A gate on `SendMessage` can only ever catch a message being sent. The failure that actually
 * costs a pair is the opposite one: a peer asks a blocking question and the receiver works
 * straight through without answering. Silence is indistinguishable, from the sender's side, from
 * "never saw it" and from "declined" — so it stalls the peer or sends them off on a guess.
 *
 * Nothing else records it. The message graph (`agent-message-graph.ts`) records sends, so a
 * session that never replies leaves no edge at all — the absence is the signal, and an absence
 * cannot be appended to a log. The transcript is the only place both directions appear:
 *
 *   inbound   a delivered peer message, carrying `from-name` and `from` attributes
 *   outbound  an assistant `tool_use` block naming the SendMessage tool
 *
 * Reading them in order gives, per peer, whether the last thing that happened was them talking
 * to us or us talking to them.
 *
 * One delivery writes several transcript records (a queue operation, an attachment, and a user
 * message), so events are not counted — only the latest line per direction per peer is kept, and
 * duplicates collapse into it harmlessly.
 */

import { z } from "zod"
import { JsonlAppendCursor } from "./utils/jsonl.ts"

/** The peer-message tag, built at runtime so this file does not match its own detector. */
const INBOUND_TAG_RE = new RegExp(`<cross${"-"}session-message([^>]*)>`, "g")

/** `from-name="peer"` — tolerating the backslash escaping a JSON transcript line applies. */
const FROM_NAME_RE = /from-name=\\?"([^"\\]+)/
/** `from="uds:/tmp/cc-socks/1234.sock"` — the routable address, distinct from the display name. */
const FROM_ADDRESS_RE = /\bfrom=\\?"([^"\\]+)/

/** A peer whose message has not been answered. */
export interface UnansweredPeer {
  /** Display name as the delivery reported it (`from-name`). */
  peer: string
  /** Routable address (`from`), when the delivery carried one. */
  address: string | null
  /** Transcript line index of the most recent unanswered message. */
  receivedAtLine: number
  /** Assistant tool calls made since that message arrived — a proxy for "worked straight through". */
  toolCallsSince: number
}

interface PeerState {
  peer: string
  address: string | null
  lastInboundLine: number
  lastOutboundLine: number
  toolCallsAtInbound: number
  /** The latest inbound message explicitly asked for no reply (#966). */
  noReplyNeeded: boolean
}

/**
 * Explicit "no reply" markers, matched anywhere in the delivered text. A trailing condition
 * ("no reply needed unless …") still counts: the sender owns the condition (#966).
 */
const NO_REPLY_RE =
  /\b(?:no (?:reply|response) (?:needed|required)|needs no (?:reply|response)|no need to (?:reply|respond))\b/i

/**
 * Normalise an address for comparison.
 *
 * A reply may be addressed by display name or by socket address, and `ListAgents` rows carry a
 * ` [ref]` suffix that senders copy verbatim. All three forms mean the same peer.
 */
function normalizeAddress(value: string): string {
  return value
    .trim()
    .replace(/\s*\[[^\]]*\]\s*$/, "")
    .toLowerCase()
}

/**
 * The text of a record that is genuinely a delivered peer message, or null.
 *
 * The tag string appears in the transcript for several reasons, and only one of them is a
 * delivery. Writing a file that documents the tag, reading that file back, or quoting it in an
 * assistant message all put the same characters in the log — and the first version of this scan
 * reported a peer called `peer` from its own test fixture within minutes of being registered.
 *
 * Deliveries take exactly three shapes, none of which an assistant record or a tool result can
 * imitate: a `queue-operation`, an `attachment`, and a `user` record whose content is a plain
 * string. A tool result is also a `user` record but carries an array, which is what separates
 * "a peer spoke" from "I read a file that mentions peers".
 */
function deliveryText(record: TranscriptRecord, rawLine: string): string | null {
  const type = record.type
  if (type === "queue-operation" || type === "attachment") return rawLine
  if (type !== "user") return null
  const content = record.message?.content
  return typeof content === "string" ? content : null
}

function readInbound(text: string): { peer: string; address: string | null } | null {
  INBOUND_TAG_RE.lastIndex = 0
  const tag = INBOUND_TAG_RE.exec(text)
  if (!tag) return null
  const attrs = tag[1] ?? ""
  const peer = FROM_NAME_RE.exec(attrs)?.[1]?.trim()
  if (!peer) return null
  const address = FROM_ADDRESS_RE.exec(attrs)?.[1]?.trim() ?? null
  return { peer, address }
}

/** The fragment of a transcript record this scan reads; everything else passes through. */
const contentBlockSchema = z.object({
  type: z.string().optional(),
  name: z.string().optional(),
  input: z.object({ to: z.string().optional() }).optional(),
})

const transcriptRecordSchema = z.object({
  type: z.string().optional(),
  message: z
    .object({
      content: z.union([z.string(), z.array(contentBlockSchema)]).optional(),
    })
    .optional(),
})

type TranscriptRecord = z.infer<typeof transcriptRecordSchema>

/** Parse one JSONL line, or null when it is not a record this scan can read. */
function parseTranscriptRecord(line: string): TranscriptRecord | null {
  try {
    const parsed = transcriptRecordSchema.safeParse(JSON.parse(line))
    return parsed.success ? parsed.data : null
  } catch {
    // A truncated tail is normal on a live transcript; skip the line rather than blinding the scan.
    return null
  }
}

/** Tool-use blocks on one record, or an empty list when the content is not block-structured. */
function toolUseBlocks(record: TranscriptRecord): z.infer<typeof contentBlockSchema>[] {
  const content = record.message?.content
  if (!Array.isArray(content)) return []
  return content.filter((block) => block.type === "tool_use")
}

/** Recipients of every SendMessage tool call on one transcript line. */
function readOutboundRecipients(record: TranscriptRecord): string[] {
  const recipients: string[] = []
  for (const block of toolUseBlocks(record)) {
    if (block.name !== "SendMessage") continue
    const to = block.input?.to
    if (typeof to === "string" && to.trim()) recipients.push(to)
  }
  return recipients
}

/** Note a delivered peer message, creating the peer's state on first sight. */
function recordInbound(
  states: Map<string, PeerState>,
  inbound: { peer: string; address: string | null },
  line: number,
  text: string,
  toolCalls: number
): void {
  const key = normalizeAddress(inbound.peer)
  const noReplyNeeded = NO_REPLY_RE.test(text)
  const existing = states.get(key)
  if (existing) {
    existing.lastInboundLine = line
    existing.address = inbound.address ?? existing.address
    existing.noReplyNeeded = noReplyNeeded
    existing.toolCallsAtInbound = toolCalls
    return
  }
  states.set(key, {
    peer: inbound.peer,
    address: inbound.address,
    lastInboundLine: line,
    lastOutboundLine: -1,
    toolCallsAtInbound: toolCalls,
    noReplyNeeded,
  })
}

/** Note a reply, matching by display name or routable address — a sender may use either. */
function recordOutbound(
  states: Map<string, PeerState>,
  recipients: readonly string[],
  line: number
): void {
  for (const recipient of recipients) {
    const target = normalizeAddress(recipient)
    for (const state of states.values()) {
      const matchesName = normalizeAddress(state.peer) === target
      const matchesAddress = state.address ? normalizeAddress(state.address) === target : false
      if (matchesName || matchesAddress) state.lastOutboundLine = line
    }
  }
}

/**
 * Fold one transcript line into the peer states, returning its tool-call count.
 *
 * A line that cannot be parsed contributes nothing and counts zero — it is skipped rather than
 * failing the scan, because a truncated tail is normal on a live transcript.
 */
class UnansweredPeerAccumulator {
  private states = new Map<string, PeerState>()
  private lineCount = 0
  private toolCalls = 0

  add(line: string): void {
    const index = this.lineCount++
    if (!line.trim()) return
    const record = parseTranscriptRecord(line)
    if (!record) return
    this.toolCalls += toolUseBlocks(record).length
    const delivered = deliveryText(record, line)
    const inbound = delivered ? readInbound(delivered) : null
    if (inbound && delivered) {
      recordInbound(this.states, inbound, index, delivered, this.toolCalls)
    }
    recordOutbound(this.states, readOutboundRecipients(record), index)
  }

  result(pendingTail = ""): UnansweredPeer[] {
    if (pendingTail) {
      /** A complete but unterminated record is provisional until its newline arrives. */
      const copy = new UnansweredPeerAccumulator()
      copy.states = new Map([...this.states].map(([key, state]) => [key, { ...state }]))
      copy.lineCount = this.lineCount
      copy.toolCalls = this.toolCalls
      copy.add(pendingTail)
      return copy.result()
    }
    return [...this.states.values()]
      .filter((state) => state.lastOutboundLine < state.lastInboundLine && !state.noReplyNeeded)
      .map((state) => ({
        peer: state.peer,
        address: state.address,
        receivedAtLine: state.lastInboundLine,
        toolCallsSince: this.toolCalls - state.toolCallsAtInbound,
      }))
      .sort((a, b) => a.receivedAtLine - b.receivedAtLine)
  }
}

/**
 * Peers whose most recent message is still unanswered, oldest first.
 *
 * Lines are raw transcript JSONL lines. Unparseable lines are skipped rather than failing the
 * scan: a truncated tail is normal on a live transcript and must not blind the whole check.
 */
export function findUnansweredPeerMessages(lines: readonly string[]): UnansweredPeer[] {
  const accumulator = new UnansweredPeerAccumulator()
  for (const line of lines) accumulator.add(line)
  return accumulator.result()
}

interface TranscriptScan {
  cursor: JsonlAppendCursor
  accumulator: UnansweredPeerAccumulator
  busy: boolean
}

/** Keep only peer state and a bounded partial line, never complete transcript text. */
export class UnansweredPeerTranscriptReader {
  private scans = new Map<string, TranscriptScan>()

  async read(path: string, signal?: AbortSignal): Promise<UnansweredPeer[]> {
    signal?.throwIfAborted()
    const existing = this.scans.get(path)
    /** Overlapping dispatches must not reduce the same append twice. */
    if (existing?.busy) return []
    const scan = existing ?? {
      cursor: new JsonlAppendCursor(),
      accumulator: new UnansweredPeerAccumulator(),
      busy: false,
    }
    this.scans.delete(path)
    this.scans.set(path, scan)
    while (this.scans.size > 32) this.scans.delete(this.scans.keys().next().value!)
    scan.busy = true
    try {
      return await this.scanFile(path, scan, signal)
    } catch (error) {
      if (this.scans.get(path) === scan) this.scans.delete(path)
      throw error
    } finally {
      scan.busy = false
    }
  }

  private async scanFile(
    path: string,
    scan: TranscriptScan,
    signal?: AbortSignal
  ): Promise<UnansweredPeer[]> {
    const file = Bun.file(path)
    const metadata = await file.stat()
    signal?.throwIfAborted()
    const update = await scan.cursor.read(file, metadata)
    if (update.kind === "cold") scan.accumulator = new UnansweredPeerAccumulator()
    const lines = update.kind === "cold" ? scan.cursor.rebuild(file, metadata) : update.lines
    let yieldedAt = performance.now()
    for await (const line of lines) {
      signal?.throwIfAborted()
      scan.accumulator.add(line)
      if (performance.now() - yieldedAt >= 8) {
        /** Promise microtasks alone starve the daemon's HTTP requests and timeout timers. */
        await Bun.sleep(0)
        signal?.throwIfAborted()
        yieldedAt = performance.now()
      }
    }
    signal?.throwIfAborted()
    return scan.accumulator.result(scan.cursor.tailText)
  }
}

/**
 * The reminder text, or null when nothing is owed.
 *
 * `minToolCalls` buys the session room to answer inside its current turn: a reminder that fires
 * on the very next tool call would nag a receiver who is already composing the reply.
 */
export function formatUnansweredPeerContext(
  unanswered: readonly UnansweredPeer[],
  minToolCalls = 3
): string | null {
  const due = unanswered.filter((entry) => entry.toolCallsSince >= minToolCalls)
  if (due.length === 0) return null

  const lines = due.map(
    (entry) =>
      `  - ${entry.peer}${entry.address ? ` (${entry.address})` : ""} — ${entry.toolCallsSince} tool calls ago, no reply sent`
  )
  const subject = due.length === 1 ? "A peer session is" : `${due.length} peer sessions are`

  return [
    `${subject} still waiting on a reply:`,
    ...lines,
    "",
    "Silence is the failure, not delay — a peer cannot tell 'working on it' from 'never saw it' from 'declined',",
    "so it will either stall or proceed on a guess. Send the answer, or a holding reply naming what you are",
    "mid-way through and when you will come back. Reply with SendMessage to the name or address above.",
  ].join("\n")
}
