import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  evaluatePretooluseMainBranchScopeGate,
  type MainBranchScopeGateDeps,
} from "../hooks/pretooluse-main-branch-scope-gate.ts"
import { getIssueStore, resetIssueStore } from "./issue-store.ts"
import type { PrBranchDetail } from "./pr-branch-detail.ts"
import { hookOutputSchema } from "./schemas.ts"
import { DEFAULT_SETTINGS, getEffectiveSwizSettings } from "./settings.ts"
import { extractPrNumber, GH_PR_MERGE_RE } from "./utils/git-utils.ts"

// ── gh pr merge command detection ────────────────────────────────────────────
// These tests verify the regex and helper used by the scope gate hook to
// intercept `gh pr merge` commands (issue #212).

describe("GH_PR_MERGE_RE (scope gate — blocked commands)", () => {
  test("matches plain gh pr merge <number>", () => {
    expect(GH_PR_MERGE_RE.test("gh pr merge 1011")).toBe(true)
  })

  test("matches gh pr merge --squash variant", () => {
    expect(GH_PR_MERGE_RE.test("gh pr merge 42 --squash")).toBe(true)
  })

  test("matches gh pr merge --rebase variant", () => {
    expect(GH_PR_MERGE_RE.test("gh pr merge 42 --rebase 2>&1")).toBe(true)
  })

  test("matches gh pr merge --merge variant", () => {
    expect(GH_PR_MERGE_RE.test("gh pr merge 42 --merge")).toBe(true)
  })

  test("matches gh pr merge --auto --squash variant", () => {
    expect(GH_PR_MERGE_RE.test("gh pr merge 42 --auto --squash")).toBe(true)
  })

  test("matches gh pr merge in && chain", () => {
    expect(GH_PR_MERGE_RE.test("git push origin feat/x && gh pr merge 42 --squash")).toBe(true)
  })

  test("matches gh pr merge after heredoc body assignment", () => {
    const command = [
      "body=$(cat <<'EOF'",
      "## Summary",
      "- sample",
      "EOF",
      ")",
      'gh pr create --body "$body"',
      "gh pr merge 1072 --squash",
    ].join("\n")
    expect(GH_PR_MERGE_RE.test(command)).toBe(true)
  })
})

describe("GH_PR_MERGE_RE (scope gate — allowed commands)", () => {
  test("does not match gh pr view", () => {
    expect(GH_PR_MERGE_RE.test("gh pr view 42")).toBe(false)
  })

  test("does not match gh pr list", () => {
    expect(GH_PR_MERGE_RE.test("gh pr list --state open")).toBe(false)
  })

  test("does not match gh pr create", () => {
    expect(GH_PR_MERGE_RE.test("gh pr create --base main")).toBe(false)
  })

  test("does not match gh pr checks", () => {
    expect(GH_PR_MERGE_RE.test("gh pr checks 42")).toBe(false)
  })

  test("does not match git push origin main", () => {
    expect(GH_PR_MERGE_RE.test("git push origin main")).toBe(false)
  })

  test("does not match echo containing gh pr merge text", () => {
    expect(GH_PR_MERGE_RE.test('echo "run gh pr merge to finish"')).toBe(false)
  })
})

describe("evaluatePretooluseMainBranchScopeGate (Pull Request merge state transitions)", () => {
  const TEST_REPO_OWNER = "mherod"
  const TEST_REPO = "mherod/swiz"
  let testStore: ReturnType<typeof getIssueStore>
  let tempDbDir: string

  function prBranchDetail(
    overrides: Pick<PrBranchDetail, "reviewDecision" | "mergeable" | "commentCount">
  ): PrBranchDetail {
    return {
      requestedReviewers: [],
      changesRequestedReviews: [],
      ...overrides,
    }
  }

  function testDeps(): Partial<MainBranchScopeGateDeps> {
    return {
      detectProjectCollaborationPolicy: async () => ({
        currentUser: "mherod",
        isCollaborative: true,
        isOrgRepo: false,
        isPersonalRepo: true,
        openPullRequestCount: 0,
        otherContributors: [],
        repoName: "swiz",
        repoOwner: TEST_REPO_OWNER,
        repoSlug: TEST_REPO,
        resolved: true,
        signals: ["mock-signal"],
      }),
      getDefaultBranch: async () => "main",
      getEffectiveSwizSettings,
      getIssueStoreReader: () => testStore.asReader(),
      getRepoSlug: async () => TEST_REPO,
      ghJsonViaDaemon: async <T>(args: string[]): Promise<T | null> => {
        if (!args.join(" ").includes("pr view 101")) return null
        return {
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          reviewDecision: "APPROVED",
        } as T
      },
      readProjectSettings: async () => ({
        trunkMode: false,
      }),
      readSwizSettings: async () => ({
        ...DEFAULT_SETTINGS,
        sessions: {},
        strictNoDirectMain: true,
      }),
    }
  }

  beforeAll(() => {
    tempDbDir = join(
      tmpdir(),
      `swiz-scope-gate-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    )
    mkdirSync(tempDbDir, { recursive: true })
    const dbPath = join(tempDbDir, "test.db")
    resetIssueStore()
    testStore = getIssueStore(dbPath)
  })

  afterAll(() => {
    testStore.close()
    resetIssueStore()
    try {
      rmSync(tempDbDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  test("strict solo pushes lead to a branch and PR without disabling the protected setting", async () => {
    const deps = testDeps()
    const collaboration = await deps.detectProjectCollaborationPolicy!(tempDbDir)
    deps.detectProjectCollaborationPolicy = () =>
      Promise.resolve({ ...collaboration, isCollaborative: false, signals: [] })
    deps.git = (args) => {
      if (args[0] === "branch") return Promise.resolve("main")
      if (args.includes("--stat")) return Promise.resolve("1 file changed, 100 insertions(+)")
      if (args.includes("--name-only")) return Promise.resolve("src/feature.ts")
      return Promise.resolve(args.includes("--verify") ? "abc" : "false")
    }
    const result = await evaluatePretooluseMainBranchScopeGate(
      { tool_name: "Bash", tool_input: { command: "git push origin main" }, cwd: tempDbDir },
      deps
    )
    const output = hookOutputSchema.parse(result).hookSpecificOutput
    expect(output?.permissionDecision).toBe("deny")
    expect(output?.permissionDecisionReason).toContain("strict-no-direct-main enabled")
    expect(output?.permissionDecisionReason).toContain("feature branch")
    expect(output?.permissionDecisionReason).toContain("/pr-open")
    expect(output?.permissionDecisionReason).not.toMatch(/swiz settings (disable|set)/)
  })

  test("allows PR merge without reviewer approval in trunk mode", async () => {
    const deps = testDeps()
    deps.readProjectSettings = async () => ({ trunkMode: true })
    deps.detectProjectCollaborationPolicy = async () => {
      throw new Error("trunk-mode merges must not query collaboration policy")
    }
    deps.ghJsonViaDaemon = async () => {
      throw new Error("trunk-mode merges must not query reviewer state")
    }

    const result = await evaluatePretooluseMainBranchScopeGate(
      {
        tool_name: "Bash",
        tool_input: {
          command: "gh pr merge 43 --squash",
          cwd: process.cwd(),
        },
        cwd: process.cwd(),
        transcript_path: "mock-transcript.jsonl",
      },
      deps
    )
    const parsed = hookOutputSchema.parse(result)

    expect(parsed.hookSpecificOutput?.permissionDecision).toBe("allow")
    expect(parsed.hookSpecificOutput?.permissionDecisionReason).toContain(
      "reviewer approval is not required"
    )
  })

  test("denies PR merge if PR has CONFLICTING mergeable status in database (Cache Fast-Path)", async () => {
    const prNumber = 123
    const headBranch = "feat/conflicting-change"

    testStore.upsertPullRequests(TEST_REPO, [
      {
        number: prNumber,
        title: "Conflicting PR",
        state: "OPEN",
        baseRefName: "main",
        headRefName: headBranch,
        updatedAt: new Date().toISOString(),
      },
    ])

    testStore.upsertPrBranchDetail(
      TEST_REPO,
      headBranch,
      prBranchDetail({
        reviewDecision: "APPROVED",
        mergeable: "CONFLICTING",
        commentCount: 5,
      })
    )

    const result = await evaluatePretooluseMainBranchScopeGate(
      {
        tool_name: "Bash",
        tool_input: {
          command: `gh pr merge ${prNumber} --squash`,
          cwd: process.cwd(),
        },
        cwd: process.cwd(),
        transcript_path: "mock-transcript.jsonl",
      },
      testDeps()
    )
    const parsed = hookOutputSchema.parse(result)

    expect(parsed.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(parsed.hookSpecificOutput?.permissionDecisionReason).toContain("CONFLICTING")
  })

  test("denies PR merge if PR has CHANGES_REQUESTED review decision (Cache Fast-Path)", async () => {
    const prNumber = 456
    const headBranch = "feat/needs-work"

    testStore.upsertPullRequests(TEST_REPO, [
      {
        number: prNumber,
        title: "Feedback PR",
        state: "OPEN",
        baseRefName: "main",
        headRefName: headBranch,
        updatedAt: new Date().toISOString(),
      },
    ])

    testStore.upsertPrBranchDetail(
      TEST_REPO,
      headBranch,
      prBranchDetail({
        reviewDecision: "CHANGES_REQUESTED",
        mergeable: "MERGEABLE",
        commentCount: 2,
      })
    )

    const result = await evaluatePretooluseMainBranchScopeGate(
      {
        tool_name: "Bash",
        tool_input: {
          command: `gh pr merge ${prNumber} --merge`,
          cwd: process.cwd(),
        },
        cwd: process.cwd(),
        transcript_path: "mock-transcript.jsonl",
      },
      testDeps()
    )
    const parsed = hookOutputSchema.parse(result)

    expect(parsed.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(parsed.hookSpecificOutput?.permissionDecisionReason).toContain("changes requested")
  })

  test("allows PR merge after daemon cache refresh clears stale CONFLICTING detail", async () => {
    const prNumber = 101
    const headBranch = "feat/refreshed-merge-state"

    testStore.upsertPullRequests(TEST_REPO, [
      {
        number: prNumber,
        title: "Refreshed PR",
        state: "OPEN",
        baseRefName: "main",
        headRefName: headBranch,
        updatedAt: new Date().toISOString(),
      },
    ])

    testStore.upsertPrBranchDetail(
      TEST_REPO,
      headBranch,
      prBranchDetail({
        reviewDecision: "APPROVED",
        mergeable: "CONFLICTING",
        commentCount: 1,
      })
    )

    const staleResult = await evaluatePretooluseMainBranchScopeGate(
      {
        tool_name: "Bash",
        tool_input: {
          command: `gh pr merge ${prNumber} --squash`,
          cwd: process.cwd(),
        },
        cwd: process.cwd(),
        transcript_path: "mock-transcript.jsonl",
      },
      testDeps()
    )
    const staleParsed = hookOutputSchema.parse(staleResult)

    expect(staleParsed.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(staleParsed.hookSpecificOutput?.permissionDecisionReason).toContain("CONFLICTING")

    testStore.upsertPrBranchDetail(
      TEST_REPO,
      headBranch,
      prBranchDetail({
        reviewDecision: "APPROVED",
        mergeable: "MERGEABLE",
        commentCount: 1,
      })
    )

    const result = await evaluatePretooluseMainBranchScopeGate(
      {
        tool_name: "Bash",
        tool_input: {
          command: `gh pr merge ${prNumber} --squash`,
          cwd: process.cwd(),
        },
        cwd: process.cwd(),
        transcript_path: "mock-transcript.jsonl",
      },
      testDeps()
    )
    const parsed = hookOutputSchema.parse(result)

    expect(parsed.hookSpecificOutput?.permissionDecision).toBe("allow")
    expect(parsed.hookSpecificOutput?.permissionDecisionReason).toContain("repository-policy-merge")
  })

  test.each([
    ["no required review", "", "CLEAN", "MERGEABLE", "allow"],
    ["null review decision", null, "CLEAN", "MERGEABLE", "allow"],
    ["approved review", "APPROVED", "CLEAN", "MERGEABLE", "allow"],
    ["required review outstanding", "REVIEW_REQUIRED", "CLEAN", "MERGEABLE", "deny"],
    ["changes requested", "CHANGES_REQUESTED", "CLEAN", "MERGEABLE", "deny"],
    ["missing review field", undefined, "CLEAN", "MERGEABLE", "deny"],
    ["unknown review state", "PENDING", "CLEAN", "MERGEABLE", "deny"],
    ["checks blocked without reviews", "", "BLOCKED", "MERGEABLE", "deny"],
    ["checks failing after approval", "APPROVED", "UNSTABLE", "MERGEABLE", "deny"],
    ["conflicts without reviews", "", "DIRTY", "CONFLICTING", "deny"],
    ["unknown mergeability", "", "UNKNOWN", "UNKNOWN", "deny"],
  ] as const)(
    "uses repository requirements: %s",
    async (_, reviewDecision, mergeStateStatus, mergeable, decision) => {
      const deps = testDeps()
      deps.ghJsonViaDaemon = async <T>(args: string[]): Promise<T | null> => {
        if (args[0] === "api") return { base: { ref: "main" } } as T
        return { reviewDecision, mergeStateStatus, mergeable } as T
      }
      const result = await evaluatePretooluseMainBranchScopeGate(
        {
          tool_name: "Bash",
          tool_input: { command: "gh pr merge 902 --squash" },
          cwd: process.cwd(),
        },
        deps
      )
      expect(hookOutputSchema.parse(result).hookSpecificOutput?.permissionDecision).toBe(decision)
    }
  )

  test("denies when live GitHub status is unavailable", async () => {
    const deps = testDeps()
    deps.ghJsonViaDaemon = async <T>(args: string[]): Promise<T | null> => {
      if (args[0] === "api") return { base: { ref: "main" } } as T
      throw new Error("GitHub unavailable")
    }
    const result = await evaluatePretooluseMainBranchScopeGate(
      {
        tool_name: "Bash",
        tool_input: { command: "gh pr merge 902 --squash" },
        cwd: process.cwd(),
      },
      deps
    )
    expect(hookOutputSchema.parse(result).hookSpecificOutput?.permissionDecision).toBe("deny")
  })
})

describe("extractPrNumber (used by scope gate for richer error messages)", () => {
  test("extracts PR number from gh pr merge <number>", () => {
    expect(extractPrNumber("gh pr merge 1011")).toBe("1011")
  })

  test("extracts PR number from gh pr merge <number> --squash", () => {
    expect(extractPrNumber("gh pr merge 42 --squash")).toBe("42")
  })

  test("extracts PR number from gh pr merge <number> --rebase", () => {
    expect(extractPrNumber("gh pr merge 99 --rebase 2>&1")).toBe("99")
  })

  test("returns null when no number present", () => {
    expect(extractPrNumber("gh pr merge --squash")).toBeNull()
  })
})
