import { describe, expect, spyOn, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { executeDispatch } from "../src/dispatch/execute.ts"
import { recordGhIncident } from "../src/gh-call-window.ts"
import { getGitClient } from "../src/git/client.ts"
import * as gitHelpers from "../src/git-helpers.ts"
import { hookOutputSchema, stopHookOutputSchema } from "../src/schemas.ts"
import * as ownershipUtils from "../src/utils/session-file-ownership.ts"
import { testSandboxHome } from "../src/utils/test-sandbox-home.ts"
import { type HookResult, runHookInProcess, useTempDir } from "../src/utils/test-utils.ts"
import stopNonDefaultBranch, {
  buildMergedPrReason,
  buildStandardFeatureBranchReason,
  buildTrunkModeOutput,
  evaluateStopNonDefaultBranch,
  isBranchGateRelaxed,
} from "./stop-non-default-branch.ts"

// Git hooks can export repository paths that take precedence over cwd. The client strips them.
async function fixtureGit(cwd: string, ...args: string[]): Promise<void> {
  const home = await testSandboxHome()
  const result = await getGitClient().run(args, { cwd, env: { HOME: home, XDG_CONFIG_HOME: home } })
  expect(result.exitCode, `git ${args.join(" ")} in ${cwd}: ${result.stderr}`).toBe(0)
}

async function initRepo(dir: string, branch = "main"): Promise<void> {
  await fixtureGit(dir, "init", "-b", branch)
  await fixtureGit(dir, "config", "user.email", "test@example.com")
  await fixtureGit(dir, "config", "user.name", "Test")
}

async function enableTrunkMode(dir: string): Promise<void> {
  await mkdir(join(dir, ".swiz"), { recursive: true })
  await writeFile(join(dir, ".swiz", "config.json"), JSON.stringify({ trunkMode: true }))
  await fixtureGit(dir, "add", "--", ".swiz/config.json")
  await fixtureGit(dir, "commit", "-m", "enable trunk mode")
}

const HOOK = "hooks/stop-non-default-branch.ts"

const tmp = useTempDir("swiz-non-default-branch-")

async function createGitRepo(branchName = "main"): Promise<string> {
  const dir = await tmp.create()
  const initialBranch = branchName === "master" ? "master" : "main"
  await initRepo(dir, initialBranch)
  await fixtureGit(dir, "commit", "--allow-empty", "-m", "init")
  if (branchName !== initialBranch) {
    await fixtureGit(dir, "checkout", "-b", branchName)
  }
  return dir
}

async function createConflictingLinkedWorktree(): Promise<string> {
  const parent = await tmp.create()
  const primary = join(parent, "primary")
  const linked = join(parent, "linked")
  await mkdir(primary)

  await initRepo(primary)
  await writeFile(join(primary, "shared.txt"), "base\n")
  await fixtureGit(primary, "add", "shared.txt")
  await fixtureGit(primary, "commit", "-m", "base")
  await fixtureGit(primary, "worktree", "add", "-b", "feature/preserve", linked)

  await writeFile(join(primary, "shared.txt"), "main\n")
  await fixtureGit(primary, "add", "shared.txt")
  await fixtureGit(primary, "commit", "-m", "main change")

  await writeFile(join(linked, "shared.txt"), "feature\n")
  await fixtureGit(linked, "add", "shared.txt")
  await fixtureGit(linked, "commit", "-m", "feature change")
  return linked
}

async function runHook(cwd: string): Promise<HookResult> {
  return await runHookInProcess(HOOK, {
    session_id: "test-session",
    cwd,
    transcript_path: "",
  })
}

describe("stop-non-default-branch", () => {
  // PROCESS_CONTRACT_TEST: raw Bun.spawnSync inherits the environment at process startup.
  test.skipIf(process.env.SWIZ_BRANCH_FIXTURE_CHILD === "1")(
    "fixture branches stay in temporary repos when Git exports the caller's repository",
    async () => {
      const caller = await createGitRepo()
      const refs = ["for-each-ref", "--format=%(HEAD) %(refname) %(objectname)", "refs/heads"]
      const before = await gitHelpers.git(refs, caller)
      expect(before).toStartWith("* refs/heads/main ")
      const proc = Bun.spawn([process.execPath, "test", "--reporter=dots", import.meta.path], {
        cwd: caller,
        env: {
          PATH: process.env.PATH,
          HOME: await tmp.create(),
          TMPDIR: await tmp.create(),
          // Without a locale, even git --version can stall on macOS in this isolated home.
          LC_ALL: "C",
          SWIZ_BRANCH_FIXTURE_CHILD: "1",
          GIT_DIR: join(caller, ".git"),
          GIT_WORK_TREE: caller,
          GIT_INDEX_FILE: join(caller, ".git", "index"),
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      await proc.exited
      expect(await gitHelpers.git(refs, caller)).toBe(before)
      expect(await gitHelpers.git(["status", "--porcelain"], caller)).toBe("")
      expect(proc.exitCode, stdout + stderr).toBe(0)
    },
    30_000
  )

  test("allows stop on main branch", async () => {
    const dir = await createGitRepo("main")
    const result = await runHook(dir)
    // Default branch should pass (no output, no block)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("")
    expect(result.json).toBeNull()
  })

  test("allows stop on master branch", async () => {
    const dir = await createGitRepo("master")

    const result = await runHook(dir)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("")
  })

  test("respects project default-branch override", async () => {
    const dir = await createGitRepo("feat/my-feature")
    await mkdir(join(dir, ".swiz"), { recursive: true })
    await writeFile(join(dir, ".swiz", "config.json"), JSON.stringify({ defaultBranch: "trunk" }))
    await fixtureGit(dir, "checkout", "-b", "trunk")

    const result = await runHook(dir)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("")
  })

  test("blocks stop on a feature branch with block decision", async () => {
    const dir = await createGitRepo("feat/issue-42-add-thing")
    const result = await runHook(dir)
    expect(result.exitCode).toBe(0)
    expect(result.json).not.toBeNull()
    expect(result.json?.decision).toBe("block")
    expect(typeof result.json?.reason).toBe("string")
  })

  test("block reason mentions the feature branch name", async () => {
    const dir = await createGitRepo("feat/my-feature")
    const result = await runHook(dir)
    expect(result.json?.reason).toContain("feat/my-feature")
  })

  test("block reason offers remediation options", async () => {
    const dir = await createGitRepo("fix/some-bug")
    const result = await runHook(dir)
    const reason = result.json?.reason as string
    // Should mention checkout or switching back to default branch
    expect(reason).toContain("git checkout")
    expect(reason).toContain("git remote -v")
    expect(reason).not.toMatch(/git push|gh pr create|\/pr-open/)
    // Should explain workflow concern
    expect(reason.toLowerCase()).toMatch(/unfinished|workflow|branch/)
  })

  test("trunk mode omits PR workflow and mentions trunk", async () => {
    const dir = await createGitRepo("feat/trunk-msg")
    await enableTrunkMode(dir)
    const result = await runHook(dir)
    expect(result.json?.decision).toBe("block")
    const reason = result.json?.reason as string
    expect(reason.toLowerCase()).toContain("trunk mode")
    expect(reason).toContain("git checkout")
    expect(reason).not.toContain("gh pr create")
    expect(reason).not.toContain("PR #")
  })

  test("requires PR preservation for a conflicting linked worktree", async () => {
    const dir = await createConflictingLinkedWorktree()
    const result = await runHook(dir)
    const reason = result.json?.reason as string

    expect(result.json?.decision).toBe("block")
    expect(reason).toContain("Preserve linked worktree branch 'feature/preserve'")
    expect(reason).toContain("Open a PR")
    expect(reason).not.toContain("git checkout main")
  })

  test("review advice never adds a stop to an already preserved linked PR", async () => {
    const cwd = await createConflictingLinkedWorktree()
    using peers = spyOn(ownershipUtils, "resolvePeerHeldFiles").mockResolvedValue({
      known: true,
      files: [],
    })
    using cli = spyOn(gitHelpers, "hasGhCli").mockReturnValue(true)
    using repo = spyOn(gitHelpers, "getRepoSlug").mockResolvedValue("fixture/repo")
    using query = spyOn(gitHelpers, "ghJsonViaDaemon").mockResolvedValue([
      { number: 42, mergeable: "CONFLICTING", reviewDecision: "CHANGES_REQUESTED" },
    ])
    expect(await evaluateStopNonDefaultBranch({ cwd, session_id: "preserved-pr" })).toEqual({})
    expect(peers).toHaveBeenCalled()
    expect(cli).toHaveBeenCalled()
    expect(repo).toHaveBeenCalled()
    expect(query).toHaveBeenCalled()
  })

  test("allows stop when not in a git repo", async () => {
    const dir = await tmp.create("swiz-not-a-repo-")
    const result = await runHook(dir)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("")
  })
})

describe("peer-held file caution (issue #842)", () => {
  const PEER_FILES = ["src/theirs.ts", "hooks/also-theirs.ts"]

  test("a finished observer may stop while preserving a peer-only dirty branch", async () => {
    const dir = await createGitRepo("feature/peer-work")
    await writeFile(join(dir, "peer.ts"), "peer work\n")
    const peers = spyOn(ownershipUtils, "resolvePeerHeldFiles").mockResolvedValue({
      known: true,
      files: ["peer.ts"],
    })
    const ownership = spyOn(ownershipUtils, "resolveSessionFileOwnershipResult").mockResolvedValue({
      known: true,
      ownership: { editedByUs: [], editedByOthers: ["peer.ts"], unattributed: [] },
    })
    const query = spyOn(gitHelpers, "ghJsonViaDaemon").mockRejectedValue(
      new Error("unexpected API")
    )
    try {
      const result = hookOutputSchema.parse(
        await evaluateStopNonDefaultBranch({ cwd: dir, session_id: "observer" })
      )
      expect(result).not.toHaveProperty("decision", "block")
      expect(result.systemMessage).toContain("Do not switch branches")
      expect(result.systemMessage).toContain("This session may stop")
      const settingsHome = await tmp.create()
      await mkdir(join(settingsHome, ".swiz"), { recursive: true })
      await Bun.write(
        join(settingsHome, ".swiz/settings.json"),
        JSON.stringify({ autoContinue: true, autoSteer: false, humaniseHookContext: false })
      )
      const dispatched = await executeDispatch({
        canonicalEvent: "stop",
        hookEventName: "Stop",
        payloadStr: JSON.stringify({ cwd: dir, session_id: "observer", _agent: "codex" }),
        settingsHomeOverride: settingsHome,
        daemonContext: true,
        manifestProvider: () =>
          Promise.resolve([{ event: "stop", hooks: [{ hook: stopNonDefaultBranch }] }]),
        replayPendingMutations: async () => {},
        disableTranscriptSummaryFallback: true,
      })
      expect(dispatched.response).not.toHaveProperty("decision", "block")
      expect(dispatched.response.continue).toBe(true)
      expect(dispatched.response.systemMessage).toContain("Do not switch branches")
      expect(dispatched.response.reason).toContain("This session may stop")
      expect(dispatched.response.stopReason).toBe(dispatched.response.reason)
      expect(query).not.toHaveBeenCalled()
      expect(await gitHelpers.git(["branch", "--show-current"], dir)).toBe("feature/peer-work")
      expect(await Bun.file(join(dir, "peer.ts")).text()).toBe("peer work\n")
    } finally {
      query.mockRestore()
      ownership.mockRestore()
      peers.mockRestore()
    }
  })

  const unresolvedOwnership: Array<{
    label: string
    result: ownershipUtils.SessionFileOwnershipResult
  }> = [
    {
      label: "this session also owns a dirty file",
      result: {
        known: true,
        ownership: { editedByUs: ["other.ts"], editedByOthers: ["peer.ts"], unattributed: [] },
      },
    },
    {
      label: "a dirty file remains unattributed",
      result: {
        known: true,
        ownership: { editedByUs: [], editedByOthers: ["peer.ts"], unattributed: ["other.ts"] },
      },
    },
    { label: "ownership discovery fails", result: { known: false, reason: "query-failed" } },
  ]

  test.each(unresolvedOwnership)("still blocks when $label", async ({ result }) => {
    const dir = await createGitRepo("feature/mixed-work")
    await writeFile(join(dir, "peer.ts"), "peer work\n")
    await writeFile(join(dir, "other.ts"), "other work\n")
    const peers = spyOn(ownershipUtils, "resolvePeerHeldFiles").mockResolvedValue({
      known: true,
      files: ["peer.ts"],
    })
    const ownership = spyOn(ownershipUtils, "resolveSessionFileOwnershipResult").mockResolvedValue(
      result
    )
    try {
      const output = hookOutputSchema.parse(
        await evaluateStopNonDefaultBranch({ cwd: dir, session_id: "observer" })
      )
      expect(output).toHaveProperty("decision", "block")
      expect(output.reason).toContain("Do not switch branches")
      expect(await gitHelpers.git(["branch", "--show-current"], dir)).toBe("feature/mixed-work")
    } finally {
      ownership.mockRestore()
      peers.mockRestore()
    }
  })

  test("control: trunk-mode output without peer files has no caution", () => {
    const reason = buildTrunkModeOutput("feat/x", "main", { known: true, files: [] }).reason ?? ""
    expect(reason).not.toContain("peer session")
    expect(reason).toContain("git checkout main")
  })

  test("trunk-mode output leads with the defer caution when a peer holds files", () => {
    const reason =
      buildTrunkModeOutput("feat/x", "main", { known: true, files: PEER_FILES }).reason ?? ""
    expect(reason.startsWith("A peer session holds uncommitted edits")).toBe(true)
    expect(reason).toContain("src/theirs.ts, hooks/also-theirs.ts")
    expect(reason).toContain("Do not switch branches")
    expect(reason).toContain("stranding the peer's work")
    expect(reason).not.toContain("git checkout")
  })

  test("control: standard reason without peer files has no caution", () => {
    const reason = buildStandardFeatureBranchReason("feat/x", "main", null, null, {
      known: true,
      files: [],
    })
    expect(reason).not.toContain("peer session")
    expect(reason).toContain("git checkout main")
  })

  test("standard reason leads with the defer caution when a peer holds files", () => {
    const reason = buildStandardFeatureBranchReason("feat/x", "main", null, null, {
      known: true,
      files: PEER_FILES,
    })
    expect(reason.startsWith("A peer session holds uncommitted edits")).toBe(true)
    expect(reason).toContain("Do not switch branches")
    expect(reason).not.toContain("git checkout")
  })

  test("PR-path reason also carries the caution", () => {
    const pr = { mergeable: "MERGEABLE", number: 7 }
    const reason = buildStandardFeatureBranchReason("feat/x", "main", pr, null, {
      known: true,
      files: PEER_FILES,
    })
    expect(reason.startsWith("A peer session holds uncommitted edits")).toBe(true)
    expect(reason).not.toContain("git checkout")
    expect(reason).not.toContain("gh pr merge")
  })

  test("long peer file lists are bounded", () => {
    const many = Array.from({ length: 25 }, (_, i) => `src/f${i}.ts`)
    const reason = buildTrunkModeOutput("feat/x", "main", { known: true, files: many }).reason ?? ""
    expect(reason).toContain("(and 5 more)")
    expect(reason).not.toContain("src/f24.ts")
  })
  test("unknown ownership replaces both trunk and PR checkout plans", () => {
    const unknown = { known: false, reason: "query-failed" } as const
    for (const reason of [
      buildTrunkModeOutput("feat/x", "main", unknown).reason,
      buildStandardFeatureBranchReason(
        "feat/x",
        "main",
        { number: 7, mergeable: "MERGEABLE" },
        null,
        unknown
      ),
    ]) {
      expect(reason).toContain("Ownership discovery is unavailable")
      expect(reason).not.toContain("git checkout")
      expect(reason).not.toContain("gh pr merge")
    }
  })
  test("missing cwd yields an inspection hold instead of inspecting the daemon checkout", async () => {
    const output = stopHookOutputSchema.parse(
      await evaluateStopNonDefaultBranch({ session_id: "self" })
    )
    expect(output.reason).toContain("missing-cwd")
    expect(output.reason).not.toContain("git checkout")
  })
})

describe("merged PR branch guidance", () => {
  test("keeps active requests on the PR branch until review clears", () => {
    const reason = buildStandardFeatureBranchReason(
      "fix",
      "main",
      {
        number: 42,
        mergeable: "MERGEABLE",
        reviewDecision: "CHANGES_REQUESTED",
      },
      null,
      { known: true, files: [] }
    )
    expect(reason).toContain("/pr-comments-address")
    expect(reason).not.toMatch(/git (checkout|switch)|gh pr merge/)
  })

  test("checks for an occupied default branch before switching", () => {
    const reason = buildMergedPrReason("feat/x", "main", { number: 42, headRefOid: "abc" }, 0)
    expect(reason).toContain("PR #42")
    expect(reason).toContain("already been merged")
    expect(reason).toContain("git worktree list")
    expect(reason).toContain("git checkout main")
    expect(reason).not.toContain("&& git pull")
    expect(reason).not.toContain("commit(s) made after")
  })

  test("warns about commits added after the merged head", () => {
    const reason = buildMergedPrReason("feat/x", "main", { number: 42, headRefOid: "abc" }, 3)
    expect(reason).toContain("3 commit(s) made after the merged PR head")
  })
})

describe("nonDefaultBranchGate setting", () => {
  test("local repositories never probe GitHub accounts or the shared query daemon", async () => {
    const dir = await createGitRepo("feature/local-only")
    const query = spyOn(gitHelpers, "ghJsonViaDaemon").mockRejectedValue(
      new Error("unexpected API")
    )
    try {
      expect(
        await evaluateStopNonDefaultBranch({
          session_id: "test-session",
          cwd: dir,
          transcript_path: "",
          _effectiveSettings: { nonDefaultBranchGate: false },
        } as never)
      ).toEqual({})
      expect(query).not.toHaveBeenCalled()
    } finally {
      query.mockRestore()
    }
  })

  test("gate off skips the generic feature-branch block", async () => {
    const dir = await createGitRepo("feature/off")
    const result = await evaluateStopNonDefaultBranch({
      session_id: "test-session",
      cwd: dir,
      transcript_path: "",
      _effectiveSettings: { nonDefaultBranchGate: false },
    } as never)
    expect(result).toEqual({})
  })

  test("an outage keeps unpublished work in place while respecting an explicit branch gate", async () => {
    const cwd = await createGitRepo("feature/saved")
    await fixtureGit(cwd, "remote", "add", "origin", "git@github.com:fixture/saved.git")
    const input = { cwd, session_id: "offline-branch" }
    using peerLookup = spyOn(ownershipUtils, "resolvePeerHeldFiles").mockResolvedValue({
      known: true,
      files: [],
    })
    using query = spyOn(gitHelpers, "ghJsonViaDaemon").mockResolvedValue(null)
    using fork = spyOn(gitHelpers, "detectForkTopology").mockResolvedValue(null)
    recordGhIncident("HTTP 410", true)
    expect(
      await evaluateStopNonDefaultBranch({ ...input, _stopContinuationMode: "delivery" })
    ).toEqual({})
    const required = hookOutputSchema.parse(await evaluateStopNonDefaultBranch(input))
    expect(required.decision).toBe("block")
    expect(required.reason).toContain("Hosted PR status is unverified")
    expect(required.reason).not.toContain("gh pr create")
    expect(await gitHelpers.git(["branch", "--show-current"], cwd)).toBe("feature/saved")
    expect(peerLookup).toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
    expect(fork).not.toHaveBeenCalled()
  })

  test("control: gate on still blocks the feature branch", async () => {
    const dir = await createGitRepo("feature/on")
    const result = await evaluateStopNonDefaultBranch({
      session_id: "test-session",
      cwd: dir,
      transcript_path: "",
      _effectiveSettings: { nonDefaultBranchGate: true },
    } as never)
    expect(result).toHaveProperty("decision", "block")
  })
})

describe("no open PR always blocks", () => {
  const base = { session_id: "s", cwd: "/x", transcript_path: "" }
  const noPr = { known: true, pr: null }
  const openPr = { known: true, pr: { number: 7, mergeable: "MERGEABLE" } }
  const unknown = { known: false, pr: null }
  const relaxers = [
    { ...base, _effectiveSettings: { nonDefaultBranchGate: false } },
    { ...base, _stopContinuationMode: "commit" },
    { ...base, _stopContinuationMode: "delivery" },
  ] as never[]

  test("gate off and restricted modes never relax a proven no-PR branch", () => {
    for (const input of relaxers) expect(isBranchGateRelaxed(input, noPr)).toBe(false)
  })

  test("control: the same inputs relax a branch with an open PR", () => {
    for (const input of relaxers) expect(isBranchGateRelaxed(input, openPr)).toBe(true)
  })

  test("control: unknown PR state keeps the gate setting authoritative", () => {
    for (const input of relaxers) expect(isBranchGateRelaxed(input, unknown)).toBe(true)
    expect(isBranchGateRelaxed(base as never, unknown)).toBe(false)
  })

  test("no-PR reason offers only open-PR or switch-back remediation", () => {
    const reason = buildStandardFeatureBranchReason("feat/x", "main", null, null, {
      known: true,
      files: [],
    })
    expect(reason).toContain("No pull request is open for 'feat/x'")
    expect(reason).toContain("1. Open a PR")
    expect(reason).toContain("git push")
    expect(reason).toContain("already finished")
    expect(reason).toContain("git worktree list")
    expect(reason).toContain("git checkout main")
    expect(reason).not.toContain("&& git pull")
    expect(reason).not.toContain("Continue work")
    expect(reason).not.toContain("Switch tasks")
  })
})

describe("background agents still running (#1058)", () => {
  const running = (type?: string) => [{ id: "b1", type, status: "running" }]

  async function stop(cwd: string, background_tasks?: unknown) {
    return hookOutputSchema.parse(
      await evaluateStopNonDefaultBranch({
        session_id: "test-session",
        cwd,
        transcript_path: "",
        background_tasks,
      } as never)
    )
  }

  test("a running agent or workflow postpones the block and nothing else does", async () => {
    const dir = await createGitRepo("feature/agents")
    for (const type of ["subagent", "workflow"]) {
      const output = await stop(dir, running(type))
      expect(output.decision).toBeUndefined()
      expect(output.systemMessage).toContain("'feature/agents'")
      expect(output.systemMessage).toContain("postponed, not cleared")
    }
    const finished = [{ id: "b1", type: "subagent", status: "completed" }]
    const others = [undefined, null, [], [null], finished, running("shell"), running("monitor")]
    for (const tasks of [...others, running()]) {
      expect((await stop(dir, tasks)).decision).toBe("block")
    }
  })

  test("covers the trunk-mode block too", async () => {
    const dir = await createGitRepo("feature/trunk")
    await enableTrunkMode(dir)
    expect((await stop(dir)).reason).toContain("main")
    expect((await stop(dir, running("subagent"))).decision).toBeUndefined()
  })

  test("says nothing when the branch would not block anyway", async () => {
    expect(await stop(await createGitRepo(), running("subagent"))).toEqual({})
  })

  test("another session's files still hold the stop", async () => {
    const dir = await createGitRepo("feature/shared")
    await writeFile(join(dir, "peer.ts"), "peer work\n")
    await writeFile(join(dir, "mine.ts"), "my work\n")
    const peers = spyOn(ownershipUtils, "resolvePeerHeldFiles").mockResolvedValue({
      known: true,
      files: ["peer.ts"],
    })
    const ownership = spyOn(ownershipUtils, "resolveSessionFileOwnershipResult").mockResolvedValue({
      known: true,
      ownership: { editedByUs: ["mine.ts"], editedByOthers: ["peer.ts"], unattributed: [] },
    })
    try {
      expect((await stop(dir, running("subagent"))).decision).toBe("block")
    } finally {
      ownership.mockRestore()
      peers.mockRestore()
    }
  })
})

describe("restricted stop continuation", () => {
  test("commit mode skips the generic feature-branch block", async () => {
    const dir = await createGitRepo("feature/commit-mode")
    const result = await evaluateStopNonDefaultBranch({
      session_id: "test-session",
      cwd: dir,
      transcript_path: "",
      _stopContinuationMode: "commit",
    } as never)
    expect(result).toEqual({})
  })

  test("control: all mode still blocks the feature branch", async () => {
    const dir = await createGitRepo("feature/all-mode")
    const result = await evaluateStopNonDefaultBranch({
      session_id: "test-session",
      cwd: dir,
      transcript_path: "",
      _stopContinuationMode: "all",
    } as never)
    expect(result).toHaveProperty("decision", "block")
  })
})
