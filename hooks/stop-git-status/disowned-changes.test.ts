import { afterEach, beforeEach, describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { join } from "node:path"
import { manageFileOwnership } from "../../src/file-ownership-tool.ts"
import { getIssueStore, resetIssueStore } from "../../src/issue-store.ts"
import { canonicalClaimPath, fileClaimProjectKey } from "../../src/session-file-claims.ts"
import * as daemonGitState from "../../src/utils/daemon-git-state.ts"
import { readDisownedPaths } from "../../src/utils/session-file-disowns.ts"
import { listLiveSessionIds } from "../../src/utils/session-file-ownership.ts"
import {
  acquireEnvLock,
  commitFile,
  makeTempGitRepo,
  releaseEnvLockFn,
  runGit,
  useTempDir,
} from "../../src/utils/test-utils.ts"
import postToolGitContext from "../posttooluse-git-context.ts"
import {
  collectShipChecklistStopParsed,
  evaluateStopShipChecklist,
} from "../stop-ship-checklist/evaluate.ts"
import { evaluateStopUnownedChanges } from "../stop-unowned-changes.ts"
import { evaluateUserpromptsubmitGitContext } from "../userpromptsubmit-git-context.ts"
import { resolveGitContext } from "./context.ts"
import { collectGitWorkflowStop, evaluateStopGitStatus } from "./evaluate.ts"

const tmp = useTempDir("swiz-stop-disown-")
const originalHome = process.env.HOME
const session = crypto.randomUUID()
const before = "dist/\n.vercel\n.env*\n"
let cwd: string
let transcript: string
let metadata: string

beforeEach(async () => {
  await acquireEnvLock()
  resetIssueStore()
  const home = await tmp.create()
  process.env.HOME = home
  cwd = canonicalClaimPath(await makeTempGitRepo(tmp))
  await commitFile(cwd, ".gitignore", "dist/\n")
  await Bun.write(join(cwd, ".gitignore"), before)
  transcript = join(home, ".codex", "sessions", "2026", `rollout-test-${session}.jsonl`)
  metadata = JSON.stringify({ type: "session_meta", payload: { id: session, cwd, source: "cli" } })
  await Bun.write(transcript, `${metadata}\n`)
})

afterEach(() => {
  resetIssueStore()
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  releaseEnvLockFn()
})

function input() {
  return {
    cwd,
    session_id: session,
    transcript_path: transcript,
    _agent: "codex",
    _stopContinuationMode: "commit",
    _effectiveSettings: {
      collaborationMode: "solo",
      autoContinue: false,
      gitStatusGate: true,
      personalRepoIssuesGate: false,
      ci: false,
    },
  }
}

function receipt(path = ".gitignore") {
  return {
    timestamp: new Date().toISOString(),
    type: "event_msg",
    payload: {
      type: "item_completed",
      thread_id: session,
      item: {
        type: "McpToolCall",
        server: "swiz",
        tool: "FileOwnership",
        status: "completed",
        arguments: { action: "disown", sessionId: session, paths: [path] },
        result: {
          structuredContent: {
            fileOwnership: { action: "disown", sessionId: session, cwd, ok: true },
          },
        },
      },
    },
  }
}

function disown() {
  const result = manageFileOwnership(
    { action: "disown", paths: [".gitignore"], sessionId: session },
    cwd
  )
  expect(result.ok).toBe(true)
  expect(result.claims).toEqual([])
}

function recordEdit(file: string, updatedAt = Date.now()) {
  getIssueStore().recordSessionEdit(fileClaimProjectKey(cwd), session, join(cwd, file), updatedAt)
}

async function expectPreserved() {
  expect(await runGit(cwd, ["diff", "--cached", "--name-only"])).toBe("")
  expect(await runGit(cwd, ["diff", "--name-only"])).toBe(".gitignore")
  expect(await Bun.file(join(cwd, ".gitignore")).text()).toBe(before)
}

async function oneUnpublishedCommit() {
  const branch = await runGit(cwd, ["branch", "--show-current"])
  await runGit(cwd, ["remote", "add", "origin", join(process.env.HOME!, "local.git")])
  await runGit(cwd, ["update-ref", `refs/remotes/origin/${branch}`, "HEAD"])
  await runGit(cwd, ["branch", "--set-upstream-to", `origin/${branch}`])
  await commitFile(cwd, "done.ts", "export {}\n")
  expect(await runGit(cwd, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"])).toBe(
    "0\t1"
  )
}

describe("Stop after a session corrects ownership", () => {
  test("leaves a disowned README revision alone after committing our earlier edit", async () => {
    disown()
    const path = join(cwd, "README.md")
    await Bun.write(path, "our edit\n")
    recordEdit("README.md")
    await runGit(cwd, ["add", "--", "README.md"])
    await runGit(cwd, ["commit", "-m", "finish README work"])
    const peer = "our edit\npeer edit\n"
    await Bun.write(path, peer)
    const prior = await collectGitWorkflowStop(input())
    expect(prior).toMatchObject({ kind: "block", action: { kind: "recovery" } })
    expect(JSON.stringify(prior)).not.toMatch(/git add|git commit|should commit/i)
    expect(await evaluateStopUnownedChanges(input())).toMatchObject({ decision: "block" })
    const selection = { action: "disown", sessionId: session, paths: ["README.md"] }
    expect(manageFileOwnership(selection, cwd).ok).toBe(true)
    resetIssueStore()
    expect(await listLiveSessionIds(cwd)).toEqual([session])
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await evaluateStopGitStatus(input())).toEqual({})
      expect(await evaluateStopUnownedChanges(input())).toEqual({})
      expect((await collectGitWorkflowStop(input())).kind).toBe("ok")
    }
    expect(await runGit(cwd, ["diff", "--cached", "--name-only"])).toBe("")
    expect(await Bun.file(path).text()).toBe(peer)
    const history = manageFileOwnership({ action: "list", paths: ["README.md"] }, cwd)
    expect(history.recentEdits).toEqual([
      expect.objectContaining({ session_id: session, file_path: path }),
    ])

    await Bun.write(path, `${peer}our follow-up\n`)
    recordEdit("README.md")
    expect(await collectGitWorkflowStop(input())).toMatchObject({
      kind: "block",
      action: { kind: "commit", reason: 'Uncommitted changes detected in "README.md".' },
    })
  })

  test("a correction cannot hide an edit of the current revision", async () => {
    recordEdit(".gitignore")
    disown()
    expect(await collectGitWorkflowStop(input())).toMatchObject({
      kind: "block",
      action: { kind: "commit" },
    })
  })

  test("a newer recorded peer edit wins over both our earlier edit and a correction", async () => {
    recordEdit(".gitignore", Date.now() - 60_000)
    getIssueStore().recordSessionEdit(fileClaimProjectKey(cwd), "peer", join(cwd, ".gitignore"))
    disown()
    expect((await resolveGitContext(input()))?.ownership).toMatchObject({
      known: true,
      ownership: { editedByOthers: [".gitignore"], editedByUs: [] },
    })
    expect(await evaluateStopGitStatus(input())).not.toHaveProperty("decision")
    await expectPreserved()
  })

  test("replays the accepted Codex correction for the only live session after its commit", async () => {
    const files = Array.from({ length: 12 }, (_, index) => `work-${index}.ts`)
    for (const file of files) {
      await Bun.write(join(cwd, file), "export {}\n")
      recordEdit(file)
    }
    await runGit(cwd, ["add", "--", ...files])
    await runGit(cwd, ["commit", "-m", "finish owned work"])
    expect((await runGit(cwd, ["show", "--pretty=", "--name-only", "HEAD"])).split("\n")).toEqual(
      files.sort()
    )
    await Bun.write(transcript, [metadata, JSON.stringify(receipt()), ""].join("\n"))
    expect(await listLiveSessionIds(cwd)).toEqual([session])
    await expectPreserved()
    for (let i = 0; i < 2; i++) {
      expect(await evaluateStopGitStatus(input())).toEqual({})
      expect(await evaluateStopUnownedChanges(input())).toEqual({})
      expect((await collectGitWorkflowStop(input())).kind).toBe("ok")
    }
    const checklist = await collectShipChecklistStopParsed({
      ...input(),
      _stopContinuationMode: "all",
    })
    expect(checklist?.blocked).toBe(false)
    await expectPreserved()
  })

  test("persists the correction across store reopen without transcript access, for this session only", async () => {
    disown()
    resetIssueStore()
    const payload = { ...input(), transcript_path: undefined }
    expect(await evaluateStopGitStatus(payload)).toEqual({})
    expect(await evaluateStopUnownedChanges(payload)).toEqual({})
    const other = { ...payload, session_id: crypto.randomUUID() }
    expect(await evaluateStopUnownedChanges(other)).toMatchObject({ decision: "block" })
    expect(await evaluateStopGitStatus(other)).toMatchObject({ decision: "block" })
    await expectPreserved()
  })

  test("prompt and tool advice never reintroduces a request to commit excluded files", async () => {
    recordEdit(".gitignore", Date.now() - 60_000)
    disown()
    const prompt = await evaluateUserpromptsubmitGitContext(input())
    // The daemon reports dirty counts without the paths needed to apply exclusions.
    const cached = daemonGitState.parseDaemonGitStateRecord({ branch: "main", unstaged: 1 })
    const fetchStatus = spyOn(daemonGitState, "fetchGitStatusFromDaemon").mockResolvedValue(cached)
    onTestFinished(() => {
      fetchStatus.mockRestore()
    })
    const tool = await postToolGitContext.run({ ...input(), tool_name: "Read", tool_input: {} })
    expect(fetchStatus).toHaveBeenCalledWith(cwd)
    for (const output of [prompt, tool]) {
      const text = JSON.stringify(output)
      expect(text).toContain("On branch")
      expect(text).not.toMatch(
        /(?:should|could) commit|Uncommitted files:|working tree is clean|\.gitignore/i
      )
    }
  })

  test("targets only actual work in a mixed checkout, then stops after that work is committed", async () => {
    recordEdit(".gitignore", Date.now() - 60_000)
    await Bun.write(join(cwd, "mine.ts"), "export {}\n")
    const mixed = await resolveGitContext(input())
    expect(mixed?.ownership).toMatchObject({
      known: true,
      ownership: { editedByUs: ["mine.ts"], unattributed: [".gitignore"] },
    })
    expect(await collectGitWorkflowStop(input())).toMatchObject({
      action: { kind: "commit", reason: 'Uncommitted changes detected in "mine.ts".' },
    })
    recordEdit("mine.ts")
    disown()
    const result = await collectGitWorkflowStop(input())
    expect(result.kind).toBe("block")
    if (result.kind !== "block") throw new Error("missing commit action")
    expect(result.action?.kind).toBe("commit")
    expect(result.action?.reason).toContain('"mine.ts"')
    expect(JSON.stringify(result)).not.toContain(".gitignore")
    expect((await resolveGitContext(input()))?.gitStatus).toMatchObject({
      total: 1,
      modified: 0,
      untracked: 1,
      lines: ["mine.ts"],
    })
    expect(await evaluateStopGitStatus(input())).toMatchObject({ decision: "block" })
    await commitFile(cwd, "mine.ts", "export {}\n")
    expect(await evaluateStopGitStatus(input())).toEqual({})
    await expectPreserved()
  })

  for (const evidence of ["edit", "claim"]) {
    test(`a real ${evidence} overrides a disown, even for the same path`, async () => {
      disown()
      await Bun.write(transcript, [metadata, JSON.stringify(receipt()), ""].join("\n"))
      if (evidence === "edit") recordEdit(".gitignore")
      else manageFileOwnership({ action: "claim", sessionId: session, paths: [".gitignore"] }, cwd)
      const result = await collectGitWorkflowStop(input())
      expect(result.kind).toBe("block")
      if (result.kind !== "block") throw new Error("missing commit action")
      expect(result.action?.kind).toBe("commit")
      expect(result.action?.reason).toContain(".gitignore")
      await expectPreserved()
    })
  }

  test("a later change to the file cannot reuse the old correction", async () => {
    recordEdit(".gitignore", Date.now() - 60_000)
    disown()
    await Bun.write(transcript, [metadata, JSON.stringify(receipt()), ""].join("\n"))
    await Bun.write(join(cwd, ".gitignore"), `${before}new-work/\n`)
    expect(await evaluateStopGitStatus(input())).toMatchObject({ decision: "block" })
  })

  test("a transcript-only correction cannot hide a later unrecorded rewrite", async () => {
    recordEdit(".gitignore", Date.now() - 60_000)
    const old = { ...receipt(), timestamp: new Date(0).toISOString() }
    const undated = { ...receipt(), timestamp: undefined }
    await Bun.write(
      transcript,
      [metadata, JSON.stringify(old), JSON.stringify(undated), ""].join("\n")
    )
    await Bun.write(join(cwd, ".gitignore"), `${before}new-work/\n`)
    expect(await evaluateStopGitStatus(input())).toMatchObject({ decision: "block" })
    await Bun.write(
      transcript,
      [metadata, JSON.stringify(old), JSON.stringify(receipt()), ""].join("\n")
    )
    expect(await evaluateStopGitStatus(input())).toEqual({})
  })

  test("requires a current Claude receipt to exclude a rewrite after our edit", async () => {
    recordEdit(".gitignore", Date.now() - 60_000)
    const call = {
      type: "tool_use",
      id: "selection",
      name: "mcp__swiz__FileOwnership",
      input: { action: "disown", sessionId: session, paths: [".gitignore"] },
    }
    const result = { type: "tool_result", tool_use_id: call.id, is_error: false }
    const check = async (timestamp?: string) => {
      const request = { type: "assistant", message: { content: [call] } }
      const response = { type: "user", timestamp, message: { content: [result] } }
      const lines = [JSON.stringify(request), JSON.stringify(response), ""]
      await Bun.write(transcript, lines.join("\n"))
      return await evaluateStopGitStatus(input())
    }
    expect(await check()).toMatchObject({ decision: "block" })
    expect(await check(new Date(0).toISOString())).toMatchObject({ decision: "block" })
    expect(await check(new Date().toISOString())).toEqual({})
  })

  test("keeps an outstanding push separate from a disowned change", async () => {
    recordEdit(".gitignore", Date.now() - 60_000)
    disown()
    await oneUnpublishedCommit()
    expect(await evaluateStopGitStatus(input())).toEqual({})
    const result = await collectGitWorkflowStop(input(), true)
    expect(result).toMatchObject({ kind: "block", action: { kind: "push" } })
    expect(JSON.stringify(result)).not.toMatch(
      /\.gitignore|peer session|git add|working tree is clean/i
    )
    await expectPreserved()
  })

  test("peer ownership leaves one commit pending until the hold clears (#1063)", async () => {
    await oneUnpublishedCommit()
    const peer = crypto.randomUUID()
    const claim = { sessionId: peer, paths: [".gitignore"] }
    expect(manageFileOwnership({ ...claim, action: "claim" }, cwd).ok).toBe(true)
    await Bun.write(join(cwd, "external.ts"), "external work\n")
    const excluded = { action: "disown", sessionId: session, paths: ["external.ts"] }
    expect(manageFileOwnership(excluded, cwd).ok).toBe(true)
    const base = input()
    const payload = {
      ...base,
      _stopContinuationMode: "delivery",
      _effectiveSettings: { ...base._effectiveSettings, autoContinue: true, trunkMode: true },
    }
    const status = ["status", "--porcelain=v2", "--branch"]
    const original = await runGit(cwd, status)
    expect(original).toContain("# branch.ab +1 -0")
    for (const stop of [evaluateStopShipChecklist, evaluateStopGitStatus]) {
      const result = await stop(payload)
      expect(result).not.toHaveProperty("decision")
      expect(result).toHaveProperty(
        "systemMessage",
        expect.stringContaining("1 unpublished commit")
      )
      expect(result).toHaveProperty("systemMessage", expect.stringContaining(".gitignore"))
      expect(JSON.stringify(result)).not.toMatch(/git add|git commit|\/push|external\.ts|delivered/)
    }
    expect(await runGit(cwd, status)).toBe(original)
    expect(await Bun.file(join(cwd, "external.ts")).text()).toBe("external work\n")
    expect(manageFileOwnership({ action: "list" }, cwd).claims[0]?.session_id).toBe(peer)
    await expectPreserved()

    expect(manageFileOwnership({ ...claim, action: "release" }, cwd).ok).toBe(true)
    disown()
    expect(await collectGitWorkflowStop(payload, true)).toMatchObject({
      kind: "block",
      action: { kind: "push" },
    })
    expect((await collectShipChecklistStopParsed(payload))?.steps[0]?.action?.kind).toBe("push")
    expect(await runGit(cwd, status)).toBe(original)
    await expectPreserved()
  })

  test("uses exact child paths when untracked files share one directory", async () => {
    disown()
    await Bun.write(join(cwd, "dir", "external.ts"), "external")
    await Bun.write(join(cwd, "dir", "mine.ts"), "mine")
    manageFileOwnership({ action: "disown", sessionId: session, paths: ["dir/external.ts"] }, cwd)
    recordEdit("dir/mine.ts")
    const status = await resolveGitContext(input())
    expect(status?.gitStatus.lines).toEqual(["dir/mine.ts"])
    expect(status?.hasUncommitted).toBe(true)
  })

  test("leaves a real peer lease intact when this session is the only live transcript", async () => {
    const peer = crypto.randomUUID()
    manageFileOwnership({ action: "claim", sessionId: peer, paths: [".gitignore"] }, cwd)
    disown()
    expect((await resolveGitContext(input()))?.ownership).toMatchObject({
      known: true,
      ownership: { editedByOthers: [".gitignore"], editedByUs: [] },
    })
    expect(manageFileOwnership({ action: "list" }, cwd).claims[0]?.session_id).toBe(peer)
    await expectPreserved()
  })

  test("failed, unrelated, foreign and quoted Codex tool calls never exempt a file", async () => {
    const failed = receipt()
    failed.payload.item.result.structuredContent.fileOwnership.ok = false
    const foreign = receipt()
    foreign.payload.thread_id = crypto.randomUUID()
    const unrelated = receipt()
    unrelated.payload.item.server = "other"
    const elsewhere = receipt()
    elsewhere.payload.item.result.structuredContent.fileOwnership.cwd = process.env.HOME!
    const pending = receipt()
    pending.payload.item.status = "in_progress"
    const quoted = { type: "user", message: { content: JSON.stringify(receipt()) } }
    const records = [failed, foreign, unrelated, elsewhere, pending, quoted]
    await Bun.write(
      transcript,
      [metadata, ...records.map((item) => JSON.stringify(item)), ""].join("\n")
    )
    expect(await readDisownedPaths(transcript, cwd)).toEqual(new Set<string>())
    expect(await evaluateStopGitStatus(input())).toMatchObject({ decision: "block" })
  })
})
