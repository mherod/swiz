// REPO_INVARIANT_TEST: Hooks and daemon modules stream large transcripts.
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { readSourceFiles } from "../test-utils/read-source-files.ts"

describe("whole-transcript reads", () => {
  test("no hook or daemon module loads a transcript as one string", async () => {
    const root = join(import.meta.dirname, "..", "..")
    const wholeRead = /Bun\.file\([^)]*transcript_?path[^)]*\)\s*\.(?:text|bytes|arrayBuffer)\(/i
    expect("await Bun.file(input.transcript_path).text()").toMatch(wholeRead)

    const offenders: string[] = []
    const glob = new Bun.Glob("{src,hooks}/**/*.ts")
    const files = [...glob.scanSync({ cwd: root })].filter((path) => !path.endsWith(".test.ts"))
    for await (const { path, text } of readSourceFiles(files, root)) {
      if (wholeRead.test(text)) offenders.push(path)
    }
    // Transcripts reach hundreds of megabytes. Use readSessionLines, readTranscriptLinesSince,
    // streamJsonlLines or reverseJsonlLines.
    expect(offenders).toEqual([])
  })
})
