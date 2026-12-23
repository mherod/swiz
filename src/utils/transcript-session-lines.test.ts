import { afterAll, describe, expect, test } from "bun:test"
import { unlink } from "node:fs/promises"
import { join } from "node:path"
import { TMP_ROOT } from "../temp-paths.ts"
import { readTranscriptLinesSince, resolveSessionLines } from "./transcript.ts"

const FALLBACK_TRANSCRIPT = join(
  TMP_ROOT,
  `transcript-session-lines-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`
)

const CURRENT_SESSION_CONSUMERS = [
  "pretooluse-no-push-when-instructed.ts",
  "pretooluse-no-phantom-task-completion.ts",
  "pretooluse-pr-head-checkout-gate.ts",
  "pretooluse-issue-workflow-gate.ts",
  "pretooluse-update-memory-enforcement.ts",
  "pretooluse-stuck-state.ts",
  "pretooluse-branch-intent-gate.ts",
  "pretooluse-infraction-escalation.ts",
  "pretooluse-offensive-language.ts",
]

afterAll(async () => {
  await unlink(FALLBACK_TRANSCRIPT).catch(() => {})
})

describe("resolveSessionLines", () => {
  test("uses valid dispatch enrichment without touching the transcript path", async () => {
    const cachedLine = JSON.stringify({ type: "user", message: { content: "cached" } })

    const lines = await resolveSessionLines(
      {
        transcript_path: "\0invalid-if-read",
        _transcriptSummary: { toolNames: [], sessionLines: [cachedLine] },
      },
      "\0invalid-if-read"
    )

    expect(lines).toEqual([cachedLine])
  })

  test("falls back to the canonical session-scoped file reader", async () => {
    const before = JSON.stringify({ type: "user", message: { content: "before" } })
    const boundary = JSON.stringify({ type: "system", content: "Compacted" })
    const after = JSON.stringify({ type: "user", message: { content: "after" } })
    await Bun.write(FALLBACK_TRANSCRIPT, [before, boundary, after].join("\n"))

    expect(await resolveSessionLines({}, FALLBACK_TRANSCRIPT)).toEqual([after])
  })
})

describe("readTranscriptLinesSince", () => {
  const now = Date.now()
  const entry = (text: string, ageMs: number) =>
    JSON.stringify({ type: "user", timestamp: new Date(now - ageMs).toISOString(), text })
  const read = async (lines: string[]) => {
    await Bun.write(FALLBACK_TRANSCRIPT, lines.join("\n"))
    return await readTranscriptLinesSince(FALLBACK_TRANSCRIPT, now - 60_000)
  }

  test("returns recent lines oldest first, across a compaction boundary", async () => {
    const first = entry("first", 30_000)
    const boundary = JSON.stringify({ type: "system", content: "Compacted" })
    const second = entry("second", 60_000)
    const last = entry("last", 1000)
    // The boundary carries no timestamp, so its age is unknown and it is left out.
    expect(await read([entry("old", 61_000), first, boundary, second, last])).toEqual([
      first,
      second,
      last,
    ])
  })

  test("looks past a few out-of-order entries but stops at a long run of old ones", async () => {
    const early = entry("early", 1000)
    const last = entry("last", 1000)
    const old = (count: number) => Array.from({ length: count }, () => entry("old", 3_600_000))
    expect(await read([early, ...old(5), last])).toEqual([early, last])
    // Stopping is what keeps the cost independent of file size.
    expect(await read([early, ...old(200), last])).toEqual([last])
  })

  test("returns nothing for a missing transcript", async () => {
    expect(await readTranscriptLinesSince(`${FALLBACK_TRANSCRIPT}.missing`, 0)).toEqual([])
  })
})

describe("whole-transcript reads", () => {
  test("no hook or daemon module loads a transcript as one string", async () => {
    const root = join(import.meta.dirname, "..", "..")
    const wholeRead = /Bun\.file\([^)]*transcript_?path[^)]*\)\s*\.(?:text|bytes|arrayBuffer)\(/i
    expect("await Bun.file(input.transcript_path).text()").toMatch(wholeRead)

    const offenders: string[] = []
    for await (const path of new Bun.Glob("{src,hooks}/**/*.ts").scan({ cwd: root })) {
      if (path.endsWith(".test.ts")) continue
      if (wholeRead.test(await Bun.file(join(root, path)).text())) offenders.push(path)
    }
    // Transcripts reach hundreds of megabytes. Use readSessionLines, readTranscriptLinesSince,
    // streamJsonlLines or reverseJsonlLines.
    expect(offenders).toEqual([])
  })
})

describe("current-session transcript consumers", () => {
  test("all use the enrichment-first resolver instead of direct session reads", async () => {
    for (const filename of CURRENT_SESSION_CONSUMERS) {
      const source = await Bun.file(join(import.meta.dirname, "..", "..", "hooks", filename)).text()
      expect(source).toContain("resolveSessionLines")
      expect(source).not.toMatch(/\breadSessionLines\b/)
    }
  })
})
