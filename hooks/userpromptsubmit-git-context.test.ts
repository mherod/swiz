import { describe, expect, mock, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { hookOutputSchema } from "../src/schemas.ts"
import { projectKeyFromCwd } from "../src/transcript-utils.ts"
import type { GitStatusV2 } from "../src/utils/git-utils.ts"
import {
  evaluateUserpromptsubmitGitContext,
  shouldEmitSteeringContext,
} from "./userpromptsubmit-git-context.ts"

const mockGitStatusByCwd = new Map<string, GitStatusV2 | null>()
const mockSessionEdits = new Map<string, { file_path: string; updated_at?: number }[]>()
const mockOtherSessionEdits = new Map<
  string,
  { session_id: string; file_path: string; updated_at: number }[]
>()

await mock.module("../src/utils/git-utils.ts", () => {
  return {
    getGitStatusV2: (cwd: string) => mockGitStatusByCwd.get(cwd) ?? null,
  }
})

await mock.module("../src/issue-store.ts", () => {
  // The hook resolves session edits via getIssueStoreReader (daemon-fallback
  // reader added in 17046fd2); getIssueStore is kept for any sync callers.
  const reader = {
    fileClaims: { list: () => [], listDisowns: () => new Map() },
    listSessionEdits: (projectKey: string, sessionId: string) => {
      return mockSessionEdits.get(`${projectKey}:${sessionId}`) ?? []
    },
    listOtherSessionEdits: (projectKey: string, sessionId: string) => {
      return mockOtherSessionEdits.get(`${projectKey}:${sessionId}`) ?? []
    },
  }
  return {
    getIssueStore: () => reader,
    getIssueStoreReader: () => reader,
  }
})

await mock.module("../src/git-helpers.ts", () => {
  return {
    git: (args: string[], cwd?: string) => {
      if (args.includes("rev-parse") && args.includes("--show-toplevel")) {
        return Promise.resolve(cwd ?? process.cwd())
      }
      return Promise.resolve("")
    },
  }
})

function testCwd(name: string): string {
  return join(tmpdir(), `swiz-userpromptsubmit-git-context-${name}`)
}

function gitStatus(overrides: Partial<GitStatusV2>): GitStatusV2 {
  return {
    added: 0,
    ahead: 0,
    behind: 0,
    branch: "main",
    deleted: 0,
    lines: [],
    modified: 0,
    total: 0,
    untracked: 0,
    upstream: "origin/main",
    upstreamGone: false,
    ...overrides,
  }
}

function additionalContext(result: unknown): string | undefined {
  return hookOutputSchema.parse(result).hookSpecificOutput?.additionalContext
}

describe("userpromptsubmit-git-context", () => {
  test("returns basic context on clean working tree", async () => {
    const cwd = testCwd("clean")
    mockGitStatusByCwd.set(cwd, gitStatus({ total: 0 }))

    const result = await evaluateUserpromptsubmitGitContext({
      session_id: "test",
      cwd,
    })

    const context = additionalContext(result)
    expect(context).toContain("On branch main tracking origin/main. The working tree is clean.")
    expect(context).not.toContain("Uncommitted files:")
  })

  test("passively preserves authoritative project trunk guidance", async () => {
    const cwd = testCwd(`trunk-authority-${crypto.randomUUID()}`)
    await mkdir(join(cwd, ".swiz"), { recursive: true })
    await Bun.write(
      join(cwd, ".swiz", "config.json"),
      JSON.stringify({ defaultBranch: "main", trunkMode: true, strictNoDirectMain: false })
    )
    mockGitStatusByCwd.set(cwd, gitStatus({ ahead: 1, total: 0 }))

    const result = await evaluateUserpromptsubmitGitContext({
      session_id: "passive-trunk-guidance",
      cwd,
    })
    const parsed = hookOutputSchema.parse(result)

    expect(parsed.systemMessage).toContain("Project trunk mode is authoritative")
    expect(parsed.systemMessage).toContain(
      "Do not create a feature branch or PR because of repository ownership or collaboration heuristics."
    )
    expect(parsed.systemMessage).not.toContain("PR merge guidance is active")
    expect(parsed.systemMessage).not.toContain("open a PR")
  })

  test("preserves explicit project branch policy when git status is unavailable", async () => {
    const cwd = testCwd(`unavailable-status-trunk-authority-${crypto.randomUUID()}`)
    await mkdir(join(cwd, ".swiz"), { recursive: true })
    await Bun.write(
      join(cwd, ".swiz", "config.json"),
      JSON.stringify({ defaultBranch: "main", trunkMode: true, strictNoDirectMain: false })
    )
    mockGitStatusByCwd.set(cwd, null)

    const result = await evaluateUserpromptsubmitGitContext({
      session_id: "passive-trunk-guidance-without-status",
      cwd,
    })
    const parsed = hookOutputSchema.parse(result)

    expect(parsed.systemMessage).toContain(
      "project trunk mode is authoritative: keep work on main and push directly when ready; repository ownership and collaboration heuristics cannot require a feature branch or PR"
    )
  })

  test("includes uncommitted file list when working tree has changes", async () => {
    const cwd = testCwd("changed")
    mockGitStatusByCwd.set(
      cwd,
      gitStatus({
        modified: 1,
        added: 1,
        lines: ["src/file1.ts", "src/file2.ts"],
        total: 2,
      })
    )

    const result = await evaluateUserpromptsubmitGitContext({
      session_id: "test",
      cwd,
    })

    const context = additionalContext(result)
    expect(context).toContain("On branch main tracking origin/main.")
    expect(context).toContain("Uncommitted files:")
    expect(context).toContain("  - src/file1.ts")
    expect(context).toContain("  - src/file2.ts")
  })

  test("clamps the uncommitted file list to max visible files (30)", async () => {
    const cwd = testCwd("clamped")
    const lines = Array.from({ length: 45 }, (_, i) => `src/file-${i}.ts`)
    mockGitStatusByCwd.set(
      cwd,
      gitStatus({
        modified: 45,
        lines,
        total: 45,
      })
    )

    const result = await evaluateUserpromptsubmitGitContext({
      session_id: "test",
      cwd,
    })

    const context = additionalContext(result)
    expect(context).toContain("Uncommitted files:")
    expect(context).toContain("  - src/file-29.ts")
    expect(context).not.toContain("  - src/file-30.ts")
    expect(context).toContain("... and 15 more file(s)")
  })

  test("partitions uncommitted files using positive session ownership evidence", async () => {
    const cwd = testCwd("partitioned")
    const projKey = projectKeyFromCwd(cwd)
    const sessionId = "session-xyz"

    // Mock two files edited by us in this session
    mockSessionEdits.set(`${projKey}:${sessionId}`, [
      { file_path: "src/file1.ts", updated_at: 20 },
      { file_path: "src/file2.ts", updated_at: 20 },
    ])
    mockOtherSessionEdits.set(`${projKey}:${sessionId}`, [
      { session_id: "other-session", file_path: "src/file3.ts", updated_at: 30 },
    ])

    mockGitStatusByCwd.set(
      cwd,
      gitStatus({
        modified: 3,
        lines: ["src/file1.ts", "src/file2.ts", "src/file3.ts"],
        total: 3,
      })
    )

    const result = await evaluateUserpromptsubmitGitContext({
      session_id: sessionId,
      cwd,
    })

    const context = additionalContext(result)
    expect(context).toContain("Uncommitted files:")
    expect(context).toContain("  Edited or explicitly held in this session:")
    expect(context).toContain("    - src/file1.ts")
    expect(context).toContain("    - src/file2.ts")
    expect(context).toContain("  Edited or explicitly held by another session (confirmed):")
    expect(context).toContain("    - src/file3.ts")
    expect(context).toContain("Don't panic.")
    expect(context).toContain("Continue as you were.")
    expect(context).toContain("Stay focused on your own task.")
    expect(context).toContain("It's going to be fine.")
    expect(context).toContain("Do not stash, revert, restore, reset, clean")
    expect(context).not.toContain(
      "    - src/file1.ts" + "\n" + "    - src/file2.ts" + "\n" + "    - src/file3.ts"
    ) // shouldn't be under one single list
  })

  test("does not add concurrent-work guidance when every dirty file belongs to this session", async () => {
    const cwd = testCwd("session-only")
    const projKey = projectKeyFromCwd(cwd)
    const sessionId = "session-only"
    mockSessionEdits.set(`${projKey}:${sessionId}`, [{ file_path: "src/mine.ts" }])
    mockGitStatusByCwd.set(
      cwd,
      gitStatus({
        modified: 1,
        lines: ["src/mine.ts"],
        total: 1,
      })
    )

    const result = await evaluateUserpromptsubmitGitContext({ session_id: sessionId, cwd })
    const context = additionalContext(result)

    expect(context).toContain("Edited or explicitly held in this session:")
    expect(context).not.toContain("Don't panic.")
  })

  test("does not mistake an unrecorded dirty file for another agent's work", async () => {
    const cwd = testCwd("unattributed")
    const sessionId = "session-unattributed"
    mockGitStatusByCwd.set(
      cwd,
      gitStatus({
        modified: 1,
        lines: ["src/possibly-mine.ts"],
        total: 1,
      })
    )

    const result = await evaluateUserpromptsubmitGitContext({ session_id: sessionId, cwd })
    const context = additionalContext(result)

    expect(context).toContain("Ownership not recorded (not evidence of another agent):")
    expect(context).toContain("    - src/possibly-mine.ts")
    expect(context).not.toContain("Edited by another active session")
    expect(context).not.toContain("Don't panic.")
  })

  describe("shouldEmitSteeringContext", () => {
    const writeTranscript = async (name: string, lines: string[]): Promise<string> => {
      const dir = join(tmpdir(), `swiz-steering-${name}-${Date.now()}`)
      await mkdir(dir, { recursive: true })
      const path = join(dir, "transcript.jsonl")
      await Bun.write(path, lines.map((l) => JSON.stringify({ type: "user", text: l })).join("\n"))
      return path
    }

    test("emits when there is no transcript to check", async () => {
      expect(await shouldEmitSteeringContext(undefined)).toBe(true)
    })

    test("emits when the session has not yet seen the block", async () => {
      const path = await writeTranscript("absent", ["On branch main.", "Tasks: 0 in_progress"])
      expect(await shouldEmitSteeringContext(path)).toBe(true)
    })

    test("suppresses a repeat once the block is already in the session", async () => {
      const path = await writeTranscript("present", [
        "On branch main.",
        "Operating instructions:\nWorkflow policy: trunk mode is on.",
      ])
      expect(await shouldEmitSteeringContext(path)).toBe(false)
    })

    test("re-emits after a compaction boundary drops the earlier block", async () => {
      const dir = join(tmpdir(), `swiz-steering-compact-${Date.now()}`)
      await mkdir(dir, { recursive: true })
      const path = join(dir, "transcript.jsonl")
      await Bun.write(
        path,
        [
          JSON.stringify({ type: "user", text: "Operating instructions:\nWorkflow policy: on." }),
          JSON.stringify({ type: "system", subtype: "compact_boundary" }),
          JSON.stringify({ type: "user", text: "carry on" }),
        ].join("\n")
      )
      expect(await shouldEmitSteeringContext(path)).toBe(true)
    })
  })
})
