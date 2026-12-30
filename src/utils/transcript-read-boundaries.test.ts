// REPO_INVARIANT_TEST: Hooks and daemon modules stream large transcripts.
import { describe, expect, test } from "bun:test"
import { join } from "node:path"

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
