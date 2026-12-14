import { expect, spyOn, test } from "bun:test"
import { utimes } from "node:fs/promises"
import { join } from "node:path"
import { executeDispatch } from "../src/dispatch/execute.ts"
import { manageFileOwnership } from "../src/file-ownership-tool.ts"
import { getIssueStore, resetIssueStore } from "../src/issue-store.ts"
import { bundledHookManifest } from "../src/manifest.ts"
import { resolveProjectRoot } from "../src/project-identity.ts"
import { projectKeyFromCwd } from "../src/project-key.ts"
import type { PostToolHookInput } from "../src/schemas.ts"
import { BRANCH_LEASE_MS } from "../src/session-branch-claims.ts"
import { gitAt } from "../src/utils/git-worktree-state.ts"
import { cleanPeerBranch } from "../src/utils/session-branch-ownership.ts"
import { LIVE_SESSION_WINDOW_MS, listLiveSessionIds } from "../src/utils/session-file-ownership.ts"
import {
  acquireEnvLock,
  commitFile,
  releaseEnvLockFn,
  useTempDir,
  writeTask,
} from "../src/utils/test-utils.ts"
import postGit from "./posttooluse-git-context.ts"
import postEdits from "./posttooluse-session-edits.ts"
import { evaluateUserpromptsubmitGitContext } from "./userpromptsubmit-git-context.ts"

const tmp = useTempDir("swiz-peer-branch-")

async function withBranchHome(run: () => Promise<void>) {
  await acquireEnvLock()
  const home = process.env.HOME
  try {
    resetIssueStore()
    process.env.HOME = await tmp.create()
    await run()
  } finally {
    resetIssueStore()
    if (home === undefined) delete process.env.HOME
    else process.env.HOME = home
    releaseEnvLockFn()
  }
}

async function fixture(settings: Record<string, unknown> = {}) {
  const root = process.env.HOME!
  const cwd = join(root, "work")
  const remote = join(root, "remote.git")
  const observer = crypto.randomUUID()
  const peer = crypto.randomUUID()
  const git = (...args: string[]) => gitAt(cwd, ...args)
  await gitAt(root, "init", "--bare", "-b", "main", remote)
  await gitAt(root, "init", "-b", "main", cwd)
  await git("config", "user.name", "Test")
  await git("config", "user.email", "test@example.com")
  await git("config", "commit.gpgsign", "false")
  await commitFile(cwd, "work.txt", "delivered\n")
  await git("remote", "add", "origin", remote)
  await git("push", "-u", "origin", "main")
  await git("switch", "-c", "feature/live")
  await git("push", "-u", "origin", "feature/live")
  await Bun.write(
    join(root, ".swiz/settings.json"),
    JSON.stringify({
      autoContinue: true,
      autoSteer: false,
      humaniseHookContext: false,
      gitStatusGate: true,
      enforceEndOfDay: true,
      personalRepoIssuesGate: false,
      ci: true,
      ...settings,
    })
  )
  const transcript = (id: string) =>
    join(process.env.HOME!, ".claude/projects", projectKeyFromCwd(cwd), `${id}.jsonl`)
  for (const id of [peer, observer]) await Bun.write(transcript(id), "{}\n")

  async function dispatch(
    event: "postToolUse" | "stop" | "sessionEnd",
    id: string,
    fields: Record<string, unknown> = {},
    daemonContext = true
  ) {
    const result = await executeDispatch({
      canonicalEvent: event,
      hookEventName: { postToolUse: "PostToolUse", stop: "Stop", sessionEnd: "SessionEnd" }[event],
      payloadStr: JSON.stringify({
        cwd,
        session_id: id,
        transcript_path: transcript(id),
        _agent: "codex",
        ...fields,
      }),
      daemonContext,
      idleSecondsProvider: () => Promise.resolve(3600),
      manifestProvider: () =>
        Promise.resolve([
          { event: "postToolUse", hooks: [{ hook: postEdits }] },
          ...bundledHookManifest.filter(
            (group) => group.event === "stop" || group.event === "sessionEnd"
          ),
        ]),
      replayPendingMutations: async () => {},
      disableTranscriptSummaryFallback: true,
    })
    return result.response
  }

  async function commit(id: string) {
    await Bun.write(join(cwd, "work.txt"), `${id} ${crypto.randomUUID()}\n`)
    await git("add", "--", "work.txt")
    const stdout = await git("commit", "-m", "work")
    await dispatch("postToolUse", id, {
      tool_name: "exec_command",
      tool_input: { cmd: "git commit -m work" },
      tool_response: { stdout, exit_code: 0 },
    })
    return stdout
  }

  const checkout = await resolveProjectRoot(cwd)
  return { cwd, checkout, git, observer, peer, commit, dispatch, transcript }
}

function expectPreserved(response: Record<string, unknown>, branch = "feature/live") {
  expect(response.continue).toBe(true)
  expect(response, String(response.reason)).not.toHaveProperty("decision", "block")
  expect(response.systemMessage).toContain(branch)
  expect(response.reason).toContain("leave the checkout")
  expect(response.stopReason).toBe(response.reason)
  expect(JSON.stringify(response)).not.toMatch(
    /git (push|checkout|switch|merge)|gh pr create|\/push|open a PR/i
  )
}

for (const [mode, settings] of [
  ["all", {}],
  ["delivery", { autoContinue: false, idleDeliveryMinutes: 1 }],
  ["commit", { autoContinue: false, idleDeliveryMinutes: 0 }],
] as const) {
  test(`finished observer leaves a peer's clean branch in place (${mode})`, () =>
    withBranchHome(async () => {
      const { cwd, checkout, git, observer, peer, commit, dispatch } = await fixture(settings)
      await commit(peer)
      expect(getIssueStore().branchClaims.active(checkout)?.sessionId).toBe(peer)
      expect(await listLiveSessionIds(cwd)).toContain(peer)
      expect(await cleanPeerBranch({ cwd: checkout, session_id: observer })).toBe("feature/live")
      const status = await git("status", "--porcelain=v2", "--branch")
      expect(status).toContain("# branch.ab +1 -0")
      expect(await git("status", "--porcelain")).toBe("")
      const index = await git("ls-files", "--stage")
      const content = await Bun.file(join(cwd, "work.txt")).text()
      expectPreserved(await dispatch("stop", observer))
      expect(await git("status", "--porcelain=v2", "--branch")).toBe(status)
      expect(await git("ls-files", "--stage")).toBe(index)
      expect(await Bun.file(join(cwd, "work.txt")).text()).toBe(content)
    }))
}

test("a clean branch alone and the owner's own commit still require delivery", () =>
  withBranchHome(async () => {
    const { observer, peer, commit, dispatch } = await fixture()
    const solo = await dispatch("stop", observer, { _peerBranch: "feature/live" })
    expect(solo.decision).toBe("block")
    expect(solo.reason).toContain("feature/live")
    await commit(peer)
    expect((await dispatch("stop", peer)).decision).toBe("block")
  }))

test("publication alone does not hand a peer's topic branch to the observer", () =>
  withBranchHome(async () => {
    const { git, observer, peer, commit, dispatch } = await fixture()
    await commit(peer)
    await git("push", "origin", "feature/live")
    expect(await git("status", "--porcelain=v2", "--branch")).toContain("# branch.ab +0 -0")
    expectPreserved(await dispatch("stop", observer))
    expect((await dispatch("stop", peer)).decision).toBe("block")
  }))

test("ownership stays in one checkout and requires an idle Git state", () =>
  withBranchHome(async () => {
    const { cwd, git, observer, peer, commit } = await fixture()
    await commit(peer)
    const clone = join(cwd, "..", "clone")
    await gitAt(cwd, "clone", "--branch", "feature/live", cwd, clone)
    const input = { cwd, session_id: observer }
    expect(await cleanPeerBranch({ ...input, cwd: clone })).toBeNull()
    expect(await cleanPeerBranch(input, { branch: "feature/other", total: 0 })).toBeNull()
    expect(await cleanPeerBranch(input)).toBe("feature/live")
    await Bun.write(join(cwd, ".git", "MERGE_HEAD"), await git("rev-parse", "HEAD"))
    expect(await cleanPeerBranch(input)).toBeNull()
  }))

test("the observer sees consistent advice on prompts, after tools and without hosted hooks", () =>
  withBranchHome(async () => {
    const { cwd, git, observer, peer, commit, dispatch } = await fixture()
    const memory = join(cwd, "CLAUDE.md")
    await Bun.write(memory, "Test project\n")
    const earlier = new Date(Date.now() - 600_000)
    await utimes(memory, earlier, earlier)
    await git("add", "--", "CLAUDE.md")
    await commit(peer)
    const input = { cwd, session_id: observer, _agent: "codex" }
    const prompt = await evaluateUserpromptsubmitGitContext(input)
    const post = await postGit.run({ ...input, tool_name: "Read", tool_input: {} })
    for (const output of [prompt, post]) {
      expect(JSON.stringify(output)).toContain("leave the checkout in place")
      expect(JSON.stringify(output)).not.toMatch(
        /should push|push directly|\/push|default-branch sync/i
      )
    }
    expect(JSON.stringify(prompt)).toContain("Task governance")
    expectPreserved(await dispatch("stop", observer, {}, false))
    expect(await Bun.file(join(cwd, ".swiz/memory-index.json")).exists()).toBe(false)
  }))

test("failed, unrelated and mismatched receipts cannot claim an existing commit", () =>
  withBranchHome(async () => {
    const { checkout, git, peer, dispatch } = await fixture()
    const stdout = await git("commit", "--allow-empty", "-m", "outside")
    for (const [command, response] of [
      ["git log", { stdout }],
      ["echo git commit", { stdout }],
      ["git commit --dry-run", { stdout }],
      ["git commit", { stdout, exit_code: 1 }],
      ["git commit", { stdout, status: "failed" }],
      ["git commit", { stdout, exitCode: "1" }],
      ["git commit", { stdout: "[feature/live 0000000] other" }],
      ["git commit", { stdout: "" }],
    ] as const) {
      await dispatch("postToolUse", peer, {
        tool_name: "Bash",
        tool_input: { command },
        tool_response: response,
      })
      expect(getIssueStore().branchClaims.active(checkout), JSON.stringify(response)).toBeNull()
    }
    await dispatch("postToolUse", peer, {
      tool_name: "functions.exec",
      tool_input: {
        code: 'text(await tools.exec_command({cmd: "git commit --allow-empty -m outside"}))',
      },
      tool_response: { output: stdout, exit_code: 0 },
    })
    expect(getIssueStore().branchClaims.active(checkout)?.sessionId).toBe(peer)
  }))

test("a verified peer commit cannot hide the observer's earlier unpushed commit", () =>
  withBranchHome(async () => {
    const { observer, peer, commit, dispatch } = await fixture()
    await commit(observer)
    await commit(peer)
    expect((await dispatch("stop", observer)).decision).toBe("block")
  }))

test("on trunk only a verified unpushed peer sequence belongs to the peer", () =>
  withBranchHome(async () => {
    const { cwd, git, observer, peer, commit, dispatch } = await fixture()
    await git("switch", "main")
    await commit(peer)
    expectPreserved(await dispatch("stop", observer), "main")
    expect((await dispatch("stop", peer)).decision).toBe("block")
    await git("push", "origin", "main")
    expect(await cleanPeerBranch({ cwd, session_id: observer })).toBeNull()
    await git("branch", "--unset-upstream")
    await commit(peer)
    expect(await cleanPeerBranch({ cwd, session_id: observer })).toBeNull()
  }))

test("a Codex workdir requires the original session's live metadata", () =>
  withBranchHome(async () => {
    const { cwd, observer, commit, dispatch } = await fixture()
    const owner = crypto.randomUUID()
    const root = process.env.HOME!
    const path = join(root, ".codex", "sessions", "2026", `rollout-test-${owner}.jsonl`)
    const transcript = (id: string, source: unknown) =>
      Bun.write(path, JSON.stringify({ type: "session_meta", payload: { id, cwd: root, source } }))
    await commit(owner)
    const input = { cwd, session_id: observer }
    await transcript(crypto.randomUUID(), "cli")
    expect(await cleanPeerBranch(input)).toBeNull()
    await transcript(owner, { subagent: { other: "guardian" } })
    expect(await cleanPeerBranch(input)).toBeNull()
    await transcript(owner, "cli")
    expectPreserved(await dispatch("stop", observer))
    const old = new Date(Date.now() - LIVE_SESSION_WINDOW_MS - 60_000)
    await utimes(path, old, old)
    expect((await dispatch("stop", observer)).decision).toBe("block")
  }))

test("active work keeps a clean branch with its owner past the original 30 minutes", () =>
  withBranchHome(async () => {
    const { checkout, peer, observer, commit, dispatch } = await fixture()
    const claims = getIssueStore().branchClaims
    const now = Date.now()
    using clock = spyOn(Date, "now").mockReturnValue(now - 45 * 60_000)
    await commit(peer)
    const original = claims.active(checkout)!
    expect(original.expiresAt).toBeLessThan(now)
    clock.mockReturnValue(now - 25 * 60_000)
    await dispatch("postToolUse", peer, {
      tool_name: "Read",
      tool_input: { file_path: "work.txt" },
      tool_response: { content: "work" },
    })
    clock.mockReturnValue(now - 5 * 60_000)
    await dispatch("postToolUse", peer, {
      tool_name: "exec_command",
      tool_input: { cmd: "bun test" },
      tool_response: { exit_code: 0 },
    })
    clock.mockRestore()
    const renewed = claims.active(checkout)
    expect(renewed).toEqual({ ...original, expiresAt: now - 5 * 60_000 + BRANCH_LEASE_MS })
    expectPreserved(await dispatch("stop", observer))
    expect(claims.active(checkout)).toEqual(renewed)
    expect((await dispatch("stop", peer)).decision).toBe("block")
  }))

test("owner activity can renew a dirty checkout without hiding changes or moving its base", () =>
  withBranchHome(async () => {
    const { cwd, checkout, observer, peer, commit, dispatch } = await fixture()
    const claims = getIssueStore().branchClaims
    await commit(peer)
    await commit(peer)
    const original = claims.active(checkout)!
    await Bun.write(join(cwd, "work.txt"), "more work")
    await dispatch("postToolUse", peer, {
      tool_name: "Edit",
      tool_input: { file_path: "work.txt" },
      tool_response: { success: true },
    })
    const renewed = claims.active(checkout)!
    expect(renewed.expiresAt).toBeGreaterThan(original.expiresAt)
    expect(renewed).toEqual({ ...original, expiresAt: renewed.expiresAt })
    expect(await cleanPeerBranch({ cwd, session_id: observer })).toBeNull()
  }))

test("only completed owner activity targeting this checkout can extend its lease", () =>
  withBranchHome(async () => {
    const { cwd, checkout, observer, peer, commit } = await fixture()
    const other = join(cwd, "..", "other")
    await commit(peer)
    await gitAt(cwd, "clone", "--branch", "feature/live", cwd, other)
    const claims = getIssueStore().branchClaims
    const original = claims.active(checkout)!
    const tool = {
      cwd,
      session_id: peer,
      tool_name: "exec_command",
      tool_input: { cmd: "git status" },
      tool_response: { exit_code: 0 },
    }
    const ignored: Partial<PostToolHookInput>[] = [
      { session_id: observer },
      { session_id: undefined },
      { _inferredFields: ["session_id"] },
      { hook_event_name: "PostToolUseFailure" },
      { tool_response: { exit_code: 1 } },
      { tool_response: { session_id: 20 } },
      { tool_response: "Process exited with code 1" },
      { tool_response: undefined },
      { tool_input: { cmd: "git commit --dry-run" } },
      { tool_input: { cmd: "bun test", workdir: other } },
      { tool_input: { cmd: `git -C "${other}" status` } },
      { tool_name: "Read", tool_input: { file_path: join(other, "work.txt") } },
      {
        tool_name: "functions.exec",
        tool_input: { code: 'tools.exec_command({cmd:"cat work.txt",workdir:target})' },
      },
      { tool_name: "TaskList", tool_input: {} },
    ]
    for (const fields of ignored) {
      await postEdits.run({ ...tool, ...fields })
      expect(claims.active(checkout), JSON.stringify(fields)).toEqual(original)
    }
    await postEdits.run({ ...tool, cwd: other, tool_input: { cmd: `git -C "${cwd}" status` } })
    expect(claims.active(checkout)!.expiresAt).toBeGreaterThan(original.expiresAt)
    claims.release(peer)
    await postEdits.run(tool)
    expect(claims.active(checkout)).toBeNull()
  }))

test("transcript inactivity and expiry independently restore the normal gate", () =>
  withBranchHome(async () => {
    const { checkout, observer, peer, commit, dispatch, transcript } = await fixture()
    await commit(peer)
    const old = new Date(Date.now() - LIVE_SESSION_WINDOW_MS - 60_000)
    await utimes(transcript(peer), old, old)
    expect((await dispatch("stop", observer)).decision).toBe("block")
    await Bun.write(transcript(peer), "{}\n")
    const leases = getIssueStore().branchClaims
    const claim = leases.active(checkout)!
    leases.release(peer)
    leases.recordCommit({ ...claim, parent: claim.base }, Date.now() - BRANCH_LEASE_MS)
    await dispatch("postToolUse", peer, {
      tool_name: "Bash",
      tool_input: { command: "bun test" },
      tool_response: { exit_code: 0 },
    })
    expect(leases.active(checkout)).toBeNull()
    expect((await dispatch("stop", observer)).decision).toBe("block")
  }))

test("a failed or inferred ownership lookup cannot waive Stop", () =>
  withBranchHome(async () => {
    const { cwd, observer, peer, commit, dispatch } = await fixture()
    await commit(peer)
    expect(await cleanPeerBranch({ cwd })).toBeNull()
    expect(await cleanPeerBranch({ session_id: observer })).toBeNull()
    expect((await dispatch("stop", observer, { session_id: undefined })).decision).toBe("block")
    using read = spyOn(getIssueStore().branchClaims, "active").mockImplementation(() => {
      throw new Error("unavailable")
    })
    expect((await dispatch("stop", observer)).decision).toBe("block")
    expect(read).toHaveBeenCalledTimes(1)
  }))

test("release is scoped to the owner and checkout and leaves file leases intact", () =>
  withBranchHome(async () => {
    const { cwd, observer, peer, commit, dispatch } = await fixture()
    await commit(peer)
    const release = (sessionId: string) =>
      manageFileOwnership({ action: "release-branch", sessionId }, cwd)
    const paths = ["work.txt"]
    manageFileOwnership({ action: "claim", sessionId: peer, paths }, cwd)
    expect(release(observer).branchReleased).toBe(false)
    expectPreserved(await dispatch("stop", observer))
    expect(release(peer).branchReleased).toBe(true)
    expect(release(peer).branchReleased).toBe(false)
    expect(manageFileOwnership({ action: "list", paths }, cwd).claims[0]?.session_id).toBe(peer)
    expect((await dispatch("stop", observer)).decision).toBe("block")
  }))

test("session end releases the owner's leases, including an untracked topic branch", () =>
  withBranchHome(async () => {
    const { git, observer, peer, commit, dispatch } = await fixture()
    await git("branch", "--unset-upstream")
    await commit(peer)
    await commit(peer)
    await dispatch("sessionEnd", observer)
    expectPreserved(await dispatch("stop", observer))
    await dispatch("sessionEnd", peer)
    expect((await dispatch("stop", observer)).decision).toBe("block")
  }))

test("switching away and back or a new unobserved tip invalidates ownership", () =>
  withBranchHome(async () => {
    const { cwd, checkout, git, observer, peer, commit, dispatch } = await fixture()
    await commit(peer)
    const claims = getIssueStore().branchClaims
    const original = claims.active(checkout)
    async function checkNoRenewal() {
      await postEdits.run({
        cwd,
        session_id: peer,
        tool_name: "Bash",
        tool_input: { command: "bun test" },
        tool_response: { exit_code: 0 },
      })
      expect(claims.active(checkout)).toEqual(original)
    }
    await git("switch", "-c", "feature/other")
    await checkNoRenewal()
    expect((await dispatch("stop", observer)).decision).toBe("block")
    await git("switch", "feature/live")
    await checkNoRenewal()
    expect(await cleanPeerBranch({ cwd, session_id: observer })).toBeNull()
    await commitFile(cwd, "unobserved", "other work")
    await checkNoRenewal()
    expect((await dispatch("stop", observer)).decision).toBe("block")
  }))

test("the observer still has to finish its own edits and its own tasks", () =>
  withBranchHome(async () => {
    const { cwd, observer, peer, commit, dispatch } = await fixture()
    await commit(peer)
    await writeTask(process.env.HOME!, observer, {
      id: "1",
      subject: "Verify export",
      status: "in_progress",
    })
    const response = await dispatch("stop", observer, { _agent: "claude" })
    expect(response.decision).toBe("block")
    expect(response.reason).toContain("Verify export")
    await Bun.write(join(cwd, "mine.txt"), "observer work")
    expect(await cleanPeerBranch({ cwd, session_id: observer })).toBeNull()
    expect((await dispatch("stop", observer)).decision).toBe("block")
  }))
