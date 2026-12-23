import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { git } from "./git-helpers.ts"
import * as issueStore from "./issue-store.ts"
import { canonicalClaimPath, fileClaimProjectKey } from "./session-file-claims.ts"
import { resolveSessionStopMode } from "./stop-continuation.ts"
import { hasRunningBackgroundTask, userDeclinedPush } from "./stop-delivery.ts"
import { useTempDir } from "./utils/test-utils.ts"

const tempDirs = useTempDir("swiz-stop-delivery-")
const SESSION = "session-under-test"
const settings = { autoContinue: false, idleDeliveryMinutes: 0, pushGate: false }

/** Shape captured from a real Claude Code Stop payload. */
const backgroundTask = (status: string) => ({
  id: "bp5x4k712",
  type: "shell",
  status,
  description: "Push the commit",
  command: "swiz push-wait origin main",
})

const typed = (content: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "user", message: { content }, ...extra })

describe("session delivery at stop", () => {
  let cwd: string
  let store: issueStore.IssueStore
  let storeSpy: ReturnType<typeof spyOn>

  const editAt = (session: string, at: number, file = "a.ts") =>
    store.recordSessionEdit(
      fileClaimProjectKey(cwd),
      session,
      canonicalClaimPath(join(cwd, file)),
      at
    )
  const mode = (input: Record<string, unknown> = {}, overrides = {}) =>
    resolveSessionStopMode({ ...settings, ...overrides }, { cwd, session_id: SESSION, ...input })

  beforeEach(async () => {
    cwd = await tempDirs.create()
    store = new issueStore.IssueStore(":memory:")
    storeSpy = spyOn(issueStore, "getIssueStore").mockReturnValue(store)
    await git(["init", "-b", "main"], cwd)
    await git(["config", "user.name", "Test User"], cwd)
    await git(["config", "user.email", "test@example.com"], cwd)
    await git(["config", "commit.gpgsign", "false"], cwd)
    await Bun.write(join(cwd, "a.ts"), "export const a = 1\n")
    await git(["add", "a.ts"], cwd)
    await git(["commit", "-m", "first"], cwd)
    expect(await git(["log", "-1", "--format=%s"], cwd)).toBe("first")
  })

  afterEach(() => {
    storeSpy.mockRestore()
    store.close()
  })

  test("requires delivery for the session's own commit, but not for anyone else's", async () => {
    expect(await mode()).toBe("commit")
    editAt("peer", Date.now())
    expect(await mode()).toBe("commit")
    editAt(SESSION, Date.now())
    expect(await mode()).toBe("delivery")
  })

  test("leaves a commit alone when a peer edited the file after this session", async () => {
    const now = Date.now()
    editAt(SESSION, now - 60_000)
    expect(await mode()).toBe("delivery")
    editAt("peer", now - 30_000)
    expect(await mode()).toBe("commit")
  })

  test("an edit an earlier commit already shipped does not claim a later commit", async () => {
    editAt(SESSION, Date.now() - 60_000)
    expect(await mode()).toBe("delivery")

    const later = Date.now() + 60 * 60_000
    const date = new Date(later).toISOString()
    await Bun.write(join(cwd, "a.ts"), "export const a = 2\n")
    const proc = Bun.spawn(["git", "commit", "-am", "someone else's", "--date", date], {
      cwd,
      env: { ...process.env, GIT_COMMITTER_DATE: date },
      stdout: "ignore",
      stderr: "ignore",
    })
    expect(await proc.exited).toBe(0)
    expect(await mode()).toBe("commit")

    editAt(SESSION, later - 60_000)
    expect(await mode()).toBe("delivery")
  })

  test("ignores an edit made long after the commit", async () => {
    editAt(SESSION, Date.now() + 10 * 60_000)
    expect(await mode()).toBe("commit")
  })

  test("a running background task lifts the check and a finished one does not", async () => {
    editAt(SESSION, Date.now())
    expect(await mode({ background_tasks: [backgroundTask("running")] })).toBe("commit")
    expect(await mode({ background_tasks: [backgroundTask("completed")] })).toBe("delivery")
    expect(await mode({ background_tasks: [] })).toBe("delivery")
  })

  test("respects push approval settings and the user's own instruction", async () => {
    editAt(SESSION, Date.now())
    expect(await mode({}, { pushGate: true })).toBe("commit")

    const transcript = join(cwd, "transcript.jsonl")
    await Bun.write(transcript, typed("Commit it but don't push"))
    expect(await mode({ transcript_path: transcript })).toBe("commit")
    await Bun.write(transcript, typed("Do not push without approval", { isMeta: true }))
    expect(await mode({ transcript_path: transcript })).toBe("delivery")
  })

  test("leaves explicit auto-continue unchanged", async () => {
    expect(
      await mode({ background_tasks: [backgroundTask("running")] }, { autoContinue: true })
    ).toBe("all")
  })
})

test("treats missing or malformed background tasks as nothing running", () => {
  for (const background_tasks of [undefined, null, "running", [null], [{}]]) {
    expect(hasRunningBackgroundTask({ background_tasks })).toBe(false)
  }
})

test("only what the user typed can decline a push, and the latest word wins", async () => {
  const path = join(await tempDirs.create(), "transcript.jsonl")
  const declined = async (...lines: string[]) => {
    await Bun.write(path, `${lines.join("\n")}\n`)
    return await userDeclinedPush(path)
  }
  const no = "Don't push yet"
  const yes = "go ahead and push"
  expect(await declined(typed(no))).toBe(true)
  expect(await declined(typed([{ type: "text", text: no }]))).toBe(true)
  expect(
    await declined(
      JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt: no } })
    )
  ).toBe(true)
  expect(await declined(typed(no), typed(yes))).toBe(false)
  expect(await declined(typed(yes), typed(no), typed("thanks"))).toBe(true)
  expect(await declined(typed(no, { isMeta: true }))).toBe(false)
  expect(await declined(typed(`<bash-stdout>${no}</bash-stdout>`))).toBe(false)
  const assistant = JSON.stringify({ type: "assistant", message: { content: no } })
  expect(await declined(assistant)).toBe(false)
  expect(await userDeclinedPush(`${path}.missing`)).toBe(false)
})
