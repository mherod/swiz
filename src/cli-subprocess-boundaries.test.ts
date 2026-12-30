// REPO_INVARIANT_TEST: CLI and hook subprocess tests document their process contracts.
import { beforeAll, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { readSourceFiles } from "./test-utils/read-source-files.ts"

const REPO_ROOT = join(import.meta.dir, "..")
const PROCESS_CONTRACT_MARKER = "PROCESS_CONTRACT_TEST:"
const SELF = "src/cli-subprocess-boundaries.test.ts"

function launchesSwizCliInSubprocess(source: string): boolean {
  return (
    (source.includes("Bun.spawn") || source.includes("Bun.spawnSync")) &&
    (source.includes('"index.ts"') || source.includes("INDEX_PATH"))
  )
}

function launchesHookInSubprocess(source: string): boolean {
  return /Bun\.spawn(?:Sync)?\(\s*\[\s*(?:process\.execPath|["']bun["'])\s*,\s*(?:["']hooks\/|HOOK(?:_PATH|_ABS|_SCRIPT)?\b|hookPath\b)/m.test(
    source
  )
}

describe("subprocess test boundaries", () => {
  const missingCli: string[] = []
  const missingHooks: string[] = []
  beforeAll(async () => {
    const glob = new Bun.Glob("{src,hooks}/**/*.test.ts")
    const files = [...glob.scanSync({ cwd: REPO_ROOT })]
    for await (const { path, text } of readSourceFiles(files, REPO_ROOT)) {
      if (text.includes(PROCESS_CONTRACT_MARKER)) continue
      if (path.startsWith("src/") && path !== SELF && launchesSwizCliInSubprocess(text)) {
        missingCli.push(path)
      }
      if (launchesHookInSubprocess(text)) missingHooks.push(path)
    }
  })

  test("requires every CLI subprocess test to document its process contract", () => {
    expect(missingCli.sort()).toEqual([])
  })

  test("requires every hook subprocess test to document its process contract", () => {
    expect(missingHooks.sort()).toEqual([])
  })
})
