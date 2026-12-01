import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  findUnansweredPeerMessages,
  formatUnansweredPeerContext,
  UnansweredPeerTranscriptReader,
} from "./unanswered-peer-messages.ts"

/** The tag is assembled at runtime so this test file does not trip the detector it exercises. */
const TAG = `<cross${"-"}session-message`

function inboundLine(
  peer: string,
  address = "uds:/tmp/cc-socks/1234.sock",
  body = "hello"
): string {
  return JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: `${TAG} from="${address}" from-name="${peer}" from-mode="bypass">\n${body}\n</cross${"-"}session-message>`,
    },
  })
}

function outboundLine(to: string): string {
  return JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", name: "SendMessage", input: { to, message: "replying" } }],
    },
  })
}

function toolCallLine(name = "Bash"): string {
  return JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", name, input: {} }] },
  })
}

describe("explicit no-reply messages (#966)", () => {
  const ADDR = "uds:/tmp/cc-socks/1234.sock"
  const tools = [toolCallLine(), toolCallLine(), toolCallLine()]

  it("does not report a latest message that says no reply is needed", () => {
    const lines = [inboundLine("peer-a", ADDR, "CLOSED window. No reply needed."), ...tools]
    expect(findUnansweredPeerMessages(lines)).toEqual([])
  })

  it("treats a conditional marker as no reply needed", () => {
    const body = "Done here; no reply needed unless you hold the git index."
    expect(findUnansweredPeerMessages([inboundLine("peer-a", ADDR, body), ...tools])).toEqual([])
  })

  it("reports a later question from the same peer again", () => {
    const lines = [
      inboundLine("peer-a", ADDR, "No reply needed."),
      toolCallLine(),
      inboundLine("peer-a", ADDR, "Are you holding the index?"),
      ...tools,
    ]
    expect(findUnansweredPeerMessages(lines).map((p) => p.peer)).toEqual(["peer-a"])
  })

  it("control: still reports an unanswered question", () => {
    const lines = [inboundLine("peer-a", ADDR, "Can you rebase first?"), ...tools]
    expect(findUnansweredPeerMessages(lines)).toHaveLength(1)
    expect(formatUnansweredPeerContext(findUnansweredPeerMessages(lines))).not.toBeNull()
  })
})

describe("UnansweredPeerTranscriptReader", () => {
  const directories: string[] = []

  async function transcript(text: string): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "swiz-peer-scan-"))
    directories.push(directory)
    const path = join(directory, "transcript.jsonl")
    await Bun.write(path, text)
    return path
  }

  afterEach(async () => {
    await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })))
  })

  it("preserves old unanswered messages while folding only new records", async () => {
    const reader = new UnansweredPeerTranscriptReader()
    const initial = `${inboundLine("peer-a")}\n${toolCallLine()}\n`
    const path = await transcript(initial)
    expect((await reader.read(path))[0]?.toolCallsSince).toBe(1)
    expect((await reader.read(path))[0]?.toolCallsSince).toBe(1)
    await Bun.write(path, `${initial}${toolCallLine()}\n${toolCallLine()}\n`)
    expect((await reader.read(path))[0]?.toolCallsSince).toBe(3)
    await Bun.write(path, `${initial}${outboundLine("peer-a")}\n`)
    expect(await reader.read(path)).toEqual([])
  })

  it("does not count an unterminated record twice when its newline arrives", async () => {
    const reader = new UnansweredPeerTranscriptReader()
    const initial = `${inboundLine("peer-a")}\n${toolCallLine()}`
    const path = await transcript(initial)
    expect((await reader.read(path))[0]?.toolCallsSince).toBe(1)
    await Bun.write(path, `${initial}\n${toolCallLine()}\n`)
    expect((await reader.read(path))[0]?.toolCallsSince).toBe(2)
  })

  it("retains a truncated record until it is complete", async () => {
    const reader = new UnansweredPeerTranscriptReader()
    const line = toolCallLine()
    const initial = `${inboundLine("peer-a")}\n`
    const path = await transcript(`${initial}${line.slice(0, 40)}`)
    expect((await reader.read(path))[0]?.toolCallsSince).toBe(0)
    await Bun.write(path, `${initial}${line}\n`)
    expect((await reader.read(path))[0]?.toolCallsSince).toBe(1)
  })

  it("rebuilds after truncation instead of retaining a stale peer", async () => {
    const reader = new UnansweredPeerTranscriptReader()
    const path = await transcript(`${inboundLine("peer-a")}\n${toolCallLine()}\n`)
    expect(await reader.read(path)).toHaveLength(1)
    await Bun.write(path, `${toolCallLine()}\n`)
    expect(await reader.read(path)).toEqual([])
  })

  it("yields during large cold scans and recovers after cancellation", async () => {
    const reader = new UnansweredPeerTranscriptReader()
    const count = 40_000
    const path = await transcript(
      `${inboundLine("peer-a")}\n${`${toolCallLine()}\n`.repeat(count)}`
    )
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10)
    try {
      await expect(reader.read(path, controller.signal)).rejects.toThrow()
    } finally {
      clearTimeout(timer)
    }
    expect((await reader.read(path))[0]?.toolCallsSince).toBe(count)
  })
})

describe("findUnansweredPeerMessages", () => {
  it("reports a peer whose message was never answered", () => {
    const result = findUnansweredPeerMessages([
      inboundLine("peer-a"),
      toolCallLine(),
      toolCallLine(),
    ])
    expect(result).toHaveLength(1)
    expect(result[0]?.peer).toBe("peer-a")
    expect(result[0]?.address).toBe("uds:/tmp/cc-socks/1234.sock")
    expect(result[0]?.toolCallsSince).toBe(2)
  })

  it("clears a peer once a reply is addressed to its name", () => {
    const result = findUnansweredPeerMessages([
      inboundLine("peer-a"),
      toolCallLine(),
      outboundLine("peer-a"),
    ])
    expect(result).toEqual([])
  })

  it("clears a peer when the reply is addressed to its socket instead of its name", () => {
    const result = findUnansweredPeerMessages([
      inboundLine("peer-a", "uds:/tmp/cc-socks/9999.sock"),
      outboundLine("uds:/tmp/cc-socks/9999.sock"),
    ])
    expect(result).toEqual([])
  })

  it("clears a peer when the reply carries a ListAgents [ref] suffix", () => {
    const result = findUnansweredPeerMessages([
      inboundLine("peer-a"),
      outboundLine("peer-a [ffec00]"),
    ])
    expect(result).toEqual([])
  })

  it("re-opens a peer that messaged again after being answered", () => {
    const result = findUnansweredPeerMessages([
      inboundLine("peer-a"),
      outboundLine("peer-a"),
      inboundLine("peer-a"),
      toolCallLine(),
    ])
    expect(result).toHaveLength(1)
    expect(result[0]?.toolCallsSince).toBe(1)
  })

  it("does not let a reply to one peer clear another", () => {
    const result = findUnansweredPeerMessages([
      inboundLine("peer-a", "uds:/tmp/cc-socks/1111.sock"),
      inboundLine("peer-b", "uds:/tmp/cc-socks/2222.sock"),
      outboundLine("peer-b"),
    ])
    expect(result.map((entry) => entry.peer)).toEqual(["peer-a"])
  })

  it("collapses the several records one delivery writes into a single pending peer", () => {
    // A delivery lands as a queue-operation, an attachment, and a user message.
    const result = findUnansweredPeerMessages([
      JSON.stringify({ type: "queue-operation", raw: `${TAG} from-name="peer-a">` }),
      JSON.stringify({ type: "attachment", raw: `${TAG} from-name="peer-a">` }),
      inboundLine("peer-a"),
      toolCallLine(),
    ])
    expect(result).toHaveLength(1)
  })

  it("skips unparseable lines rather than abandoning the scan", () => {
    const result = findUnansweredPeerMessages([inboundLine("peer-a"), "{not json", toolCallLine()])
    expect(result).toHaveLength(1)
  })

  // Regression: the first version reported a peer named "peer" from its own test fixture. Writing
  // a file that documents the tag, reading it back, or quoting it all put the characters in the
  // transcript without a peer having spoken.
  it("ignores the tag inside an assistant tool call that writes a file", () => {
    const write = JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            name: "Write",
            input: { content: `${TAG} from="uds:/x.sock" from-name="peer">` },
          },
        ],
      },
    })
    expect(findUnansweredPeerMessages([write, toolCallLine()])).toEqual([])
  })

  it("ignores the tag inside a tool result that read a file back", () => {
    const toolResult = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", content: `${TAG} from-name="peer">` }],
      },
    })
    expect(findUnansweredPeerMessages([toolResult, toolCallLine()])).toEqual([])
  })

  it("ignores the tag quoted in assistant prose", () => {
    const prose = JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: `${TAG} from-name="peer">` }] },
    })
    expect(findUnansweredPeerMessages([prose, toolCallLine()])).toEqual([])
  })

  it("reports nothing when no peer message was ever received", () => {
    expect(findUnansweredPeerMessages([toolCallLine(), toolCallLine()])).toEqual([])
  })
})

describe("formatUnansweredPeerContext", () => {
  const pending = {
    peer: "peer-a",
    address: "uds:/tmp/1.sock",
    receivedAtLine: 0,
    toolCallsSince: 5,
  }

  it("stays silent below the tool-call threshold", () => {
    expect(formatUnansweredPeerContext([{ ...pending, toolCallsSince: 2 }], 3)).toBeNull()
  })

  // Control for the assertion above: the same input above the threshold must produce text,
  // otherwise the silence being asserted could come from any unrelated early return.
  it("emits a reminder at or above the threshold", () => {
    const context = formatUnansweredPeerContext([pending], 3)
    expect(context).toContain("peer-a")
    expect(context).toContain("still waiting on a reply")
  })

  it("counts multiple waiting peers in the subject line", () => {
    const context = formatUnansweredPeerContext([pending, { ...pending, peer: "peer-b" }], 3)
    expect(context).toContain("2 peer sessions are")
  })

  it("returns null for an empty list", () => {
    expect(formatUnansweredPeerContext([], 3)).toBeNull()
  })
})
