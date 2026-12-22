import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { statSync } from "node:fs"
import { mkdir, unlink, utimes } from "node:fs/promises"
import { join } from "node:path"
import { manageFileOwnership } from "../../src/file-ownership-tool.ts"
import { getIssueStore, resetIssueStore } from "../../src/issue-store.ts"
import { projectKeyFromCwd } from "../../src/project-key.ts"
import { canonicalClaimPath, fileClaimProjectKey } from "../../src/session-file-claims.ts"
import { listLiveSessionIds } from "../../src/utils/session-file-ownership.ts"
import {
  acquireEnvLock,
  commitFile,
  makeTempGitRepo,
  releaseEnvLockFn,
  useTempDir,
} from "../../src/utils/test-utils.ts"
import { evaluateStopUnownedChanges } from "../stop-unowned-changes.ts"
import { evaluateUserpromptsubmitGitContext } from "../userpromptsubmit-git-context.ts"
import { resolveGitContext } from "./context.ts"
import { evaluateStopGitStatus } from "./evaluate.ts"

const tmp = useTempDir("swiz-pre-session-")
const originalHome = process.env.HOME
const session = crypto.randomUUID()
let cwd: string
let transcript: string

beforeEach(async () => {
  await acquireEnvLock()
  resetIssueStore()
  process.env.HOME = await tmp.create()
  cwd = canonicalClaimPath(await makeTempGitRepo(tmp))
  await commitFile(cwd, "docs/tracked.md", "committed\n")
  await commitFile(cwd, "docs/removed.md", "committed\n")
})

afterEach(() => {
  resetIssueStore()
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  releaseEnvLockFn()
})

/** Start the only live session, after everything already on disk. */
async function startSession(dated = true) {
  await Bun.sleep(15)
  const dir = join(process.env.HOME!, ".claude", "projects", projectKeyFromCwd(cwd))
  await mkdir(dir, { recursive: true })
  transcript = join(dir, `${session}.jsonl`)
  const at = dated ? new Date().toISOString() : undefined
  const lines = [
    { type: "summary", summary: "Undated first line" },
    { type: "user", timestamp: at, cwd, sessionId: session, message: { content: "Look around" } },
  ]
  await Bun.write(transcript, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`)
  expect(await listLiveSessionIds(cwd)).toEqual([session])
  await Bun.sleep(15)
}

function recordEdit(file: string) {
  getIssueStore().recordSessionEdit(fileClaimProjectKey(cwd), session, join(cwd, file))
}

function input() {
  return {
    cwd,
    session_id: session,
    transcript_path: transcript,
    _stopContinuationMode: "commit",
    _effectiveSettings: { collaborationMode: "solo", autoContinue: false, gitStatusGate: true },
  }
}

async function ownership() {
  const result = (await resolveGitContext(input()))?.ownership
  if (!result?.known) throw new Error("ownership unavailable")
  return result.ownership
}

describe("files changed before the session started (#1037)", () => {
  test("modified, deleted and untracked files are not called this session's work", async () => {
    await Bun.write(join(cwd, "docs/tracked.md"), "changed earlier\n")
    await unlink(join(cwd, "docs/removed.md"))
    await Bun.write(join(cwd, "local-notes.txt"), "mine, keep\n")
    await startSession()

    const { editedByUs, unattributed } = await ownership()
    expect(editedByUs).toEqual([])
    expect(unattributed.toSorted()).toEqual([
      "docs/removed.md",
      "docs/tracked.md",
      "local-notes.txt",
    ])
    const prompt = JSON.stringify(await evaluateUserpromptsubmitGitContext(input()))
    expect(prompt).toContain("Ownership not recorded")
    expect(prompt).not.toContain("held in this session")
  })

  test("the session's own changes are still its own, beside earlier ones", async () => {
    await Bun.write(join(cwd, "local-notes.txt"), "mine, keep\n")
    await startSession()
    await Bun.write(join(cwd, "docs/tracked.md"), "changed now\n")
    await unlink(join(cwd, "docs/removed.md"))
    recordEdit("docs/removed.md")
    await Bun.write(join(cwd, "new.ts"), "export {}\n")

    const { editedByUs, unattributed } = await ownership()
    expect(editedByUs.toSorted()).toEqual(["docs/removed.md", "docs/tracked.md", "new.ts"])
    expect(unattributed).toEqual(["local-notes.txt"])
    const stop = await evaluateStopGitStatus(input())
    expect(stop).toMatchObject({ decision: "block" })
    expect(JSON.stringify(stop)).not.toContain("git add .")
    expect(JSON.stringify(stop)).not.toMatch(/git add -- [^\n]*local-notes/)
  })

  test("an earlier file that the session then changes becomes its own", async () => {
    const path = join(cwd, "local-notes.txt")
    await Bun.write(path, "before\n")
    await startSession()
    await Bun.write(path, "after\n")
    /** Restoring an old modification date does not hide the change. */
    await utimes(path, new Date(0), new Date(0))
    expect((await ownership()).editedByUs).toEqual(["local-notes.txt"])
  })

  test("a recorded edit wins over the file's date", async () => {
    await Bun.write(join(cwd, "local-notes.txt"), "before\n")
    await startSession()
    recordEdit("local-notes.txt")
    expect((await ownership()).editedByUs).toEqual(["local-notes.txt"])
  })

  test("an earlier deletion stays separate when the session works in the same folder", async () => {
    await unlink(join(cwd, "docs/removed.md"))
    await startSession()
    await Bun.write(join(cwd, "docs/new.md"), "new\n")
    const { editedByUs, unattributed } = await ownership()
    expect(editedByUs).toEqual(["docs/new.md"])
    expect(unattributed).toEqual(["docs/removed.md"])
  })

  test("a new folder counts as earlier only when everything in it is", async () => {
    await Bun.write(join(cwd, "drafts/deep/old.md"), "old\n")
    await startSession()
    const context = async () => JSON.stringify(await evaluateUserpromptsubmitGitContext(input()))
    expect(await context()).toContain("Ownership not recorded")
    await Bun.write(join(cwd, "drafts/deep/new.md"), "new\n")
    expect(await context()).toContain("held in this session")
  })

  test("a name that Git quotes is never mistaken for an earlier deletion", async () => {
    await Bun.write(join(cwd, "docs/café.md"), "before\n")
    await startSession()
    await Bun.write(join(cwd, "docs/café.md"), "changed now\n")
    const { editedByUs, unattributed } = await ownership()
    expect(editedByUs).toHaveLength(1)
    expect(unattributed).toEqual([])
  })

  test.skipIf(!statSync(import.meta.path).birthtimeMs)(
    "at the first prompt, before anything is dated, the transcript's creation time is used",
    async () => {
      await Bun.write(join(cwd, "local-notes.txt"), "mine, keep\n")
      await startSession(false)
      await Bun.write(join(cwd, "new.ts"), "export {}\n")
      const { editedByUs, unattributed } = await ownership()
      expect(editedByUs).toEqual(["new.ts"])
      expect(unattributed).toEqual(["local-notes.txt"])
    }
  )

  test("without a transcript, the only live session keeps every file", async () => {
    await Bun.write(join(cwd, "local-notes.txt"), "mine\n")
    await startSession()
    const context = await resolveGitContext({ ...input(), transcript_path: undefined })
    expect(context?.ownership).toMatchObject({ ownership: { editedByUs: ["local-notes.txt"] } })
  })

  test("one disown settles later stops until the file changes", async () => {
    const path = join(cwd, "local-notes.txt")
    await Bun.write(path, "mine, keep\n")
    await startSession()
    const blocked = await evaluateStopUnownedChanges(input())
    expect(blocked).toMatchObject({ decision: "block" })
    expect(JSON.stringify(blocked)).toContain("disown")
    expect(JSON.stringify(await evaluateStopGitStatus(input()))).not.toMatch(/git (add|commit)/)

    const selection = { action: "disown", sessionId: session, paths: ["local-notes.txt"] }
    expect(manageFileOwnership(selection as never, cwd).ok).toBe(true)
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await evaluateStopGitStatus(input())).toEqual({})
      expect(await evaluateStopUnownedChanges(input())).toEqual({})
    }
    await Bun.write(path, "changed after the disown\n")
    expect(await evaluateStopGitStatus(input())).toMatchObject({ decision: "block" })
  })
})
