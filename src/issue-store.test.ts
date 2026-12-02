import { Database } from "bun:sqlite"
import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { githubIdentities } from "./github-identity.ts"
import {
  DaemonBackedIssueStore,
  DEFAULT_TTL_MS,
  fetchGhJson,
  GhCliGitHubClient,
  type GitHubClient,
  getIssueStore,
  ghListToRestFallback,
  ISSUE_STORE_RETENTION,
  IssueStore,
  type IssueStoreReader,
  replayPendingMutations,
  resetDaemonBackedStore,
  resetIssueStore,
  syncUpstreamState,
  tryRestFallback,
} from "./issue-store.ts"

function createStore(): IssueStore {
  const dir = join(
    tmpdir(),
    `swiz-issue-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
  )
  mkdirSync(dir, { recursive: true })
  return new IssueStore(join(dir, "test.db"))
}

let bunSpawnTestMutex: Promise<void> = Promise.resolve()

async function lockBunSpawn(): Promise<() => void> {
  let release!: () => void
  const previous = bunSpawnTestMutex
  bunSpawnTestMutex = new Promise<void>((resolve) => {
    release = resolve
  })
  await previous
  const identity = spyOn(githubIdentities, "resolve").mockResolvedValue({
    host: "github.com",
    login: "fixture",
    email: "fixture@example.test",
    environment: (base = {}) => base,
    api: async <T>() => [] as T,
  })
  return () => {
    identity.mockRestore()
    release()
  }
}

function createMockSpawnResult(stdout = "", stderr = "", exitCode = 0) {
  return {
    exited: Promise.resolve(),
    exitCode,
    stdout: new ReadableStream({
      start(controller) {
        if (stdout) controller.enqueue(new TextEncoder().encode(stdout))
        controller.close()
      },
    }),
    stderr: new ReadableStream({
      start(controller) {
        if (stderr) controller.enqueue(new TextEncoder().encode(stderr))
        controller.close()
      },
    }),
  }
}

describe("DEFAULT_TTL_MS", () => {
  test("does not exceed 5 minutes (GitHub cache TTL cap)", () => {
    expect(DEFAULT_TTL_MS).toBeLessThanOrEqual(5 * 60 * 1000)
  })
})

describe("IssueStore", () => {
  test("upserts and lists issues within TTL", () => {
    const store = createStore()
    try {
      const issues = [
        { number: 1, title: "First", labels: [] },
        { number: 2, title: "Second", labels: [{ name: "bug" }] },
      ]
      store.upsertIssues("owner/repo", issues)

      const result = store.listIssues<{ number: number; title: string }>("owner/repo")
      expect(result).toHaveLength(2)
      expect(result.map((r) => r.number).sort()).toEqual([1, 2])
    } finally {
      store.close()
    }
  })

  test("returns empty list for unknown repo", () => {
    const store = createStore()
    try {
      const result = store.listIssues("unknown/repo")
      expect(result).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  test("respects TTL — expired issues are excluded", () => {
    const store = createStore()
    try {
      store.upsertIssues("owner/repo", [{ number: 1, title: "Old" }])
      const result = store.listIssues("owner/repo", 0)
      expect(result).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  test("getIssue returns a single cached issue", () => {
    const store = createStore()
    try {
      store.upsertIssues("owner/repo", [{ number: 42, title: "The answer" }])
      const issue = store.getIssue<{ number: number; title: string }>("owner/repo", 42)
      expect(issue).not.toBeNull()
      expect(issue!.title).toBe("The answer")
    } finally {
      store.close()
    }
  })

  test("getIssue returns null for missing issue", () => {
    const store = createStore()
    try {
      const issue = store.getIssue("owner/repo", 999)
      expect(issue).toBeNull()
    } finally {
      store.close()
    }
  })

  test("removeIssue deletes from cache", () => {
    const store = createStore()
    try {
      store.upsertIssues("owner/repo", [
        { number: 1, title: "Keep" },
        { number: 2, title: "Remove" },
      ])
      store.removeIssue("owner/repo", 2)
      const result = store.listIssues<{ number: number }>("owner/repo")
      expect(result).toHaveLength(1)
      expect(result[0]!.number).toBe(1)
    } finally {
      store.close()
    }
  })

  test("upsert replaces existing issue data", () => {
    const store = createStore()
    try {
      store.upsertIssues("owner/repo", [{ number: 1, title: "Original" }])
      store.upsertIssues("owner/repo", [{ number: 1, title: "Updated" }])
      const issue = store.getIssue<{ title: string }>("owner/repo", 1)
      expect(issue!.title).toBe("Updated")
    } finally {
      store.close()
    }
  })
})

describe("Mutation queue", () => {
  test("queues and retrieves mutations", () => {
    const store = createStore()
    try {
      store.queueMutation("owner/repo", { type: "close", number: 42 })
      store.queueMutation("owner/repo", { type: "comment", number: 42, body: "Fixed" })

      const pending = store.getPendingMutations("owner/repo")
      expect(pending).toHaveLength(2)
      expect(JSON.parse(pending[0]!.mutation).type).toBe("close")
      expect(JSON.parse(pending[1]!.mutation).type).toBe("comment")
      expect(JSON.parse(pending[1]!.mutation).body).toBe("Fixed")
    } finally {
      store.close()
    }
  })

  test("pendingCount returns correct count", () => {
    const store = createStore()
    try {
      expect(store.pendingCount("owner/repo")).toBe(0)
      store.queueMutation("owner/repo", { type: "close", number: 1 })
      store.queueMutation("owner/repo", { type: "close", number: 2 })
      expect(store.pendingCount("owner/repo")).toBe(2)
    } finally {
      store.close()
    }
  })

  test("markAttempted increments attempt count", () => {
    const store = createStore()
    try {
      store.queueMutation("owner/repo", { type: "close", number: 1 })
      const before = store.getPendingMutations("owner/repo")
      expect(before[0]!.attempts).toBe(0)
      store.markAttempted(before[0]!.id)
      const after = store.getPendingMutations("owner/repo")
      expect(after[0]!.attempts).toBe(1)
      expect(after[0]!.last_attempt).not.toBeNull()
    } finally {
      store.close()
    }
  })

  test("removeMutation deletes from queue", () => {
    const store = createStore()
    try {
      store.queueMutation("owner/repo", { type: "close", number: 1 })
      const pending = store.getPendingMutations("owner/repo")
      store.removeMutation(pending[0]!.id)
      expect(store.pendingCount("owner/repo")).toBe(0)
    } finally {
      store.close()
    }
  })

  test("queues PR mutation types", () => {
    const store = createStore()
    try {
      store.queueMutation("owner/repo", { type: "pr_comment", number: 10, body: "LGTM" })
      store.queueMutation("owner/repo", { type: "pr_merge", number: 10 })
      store.queueMutation("owner/repo", {
        type: "pr_review",
        number: 10,
        body: "Approved",
        reviewEvent: "APPROVE",
      })

      const pending = store.getPendingMutations("owner/repo")
      expect(pending).toHaveLength(3)
      expect(JSON.parse(pending[0]!.mutation).type).toBe("pr_comment")
      expect(JSON.parse(pending[1]!.mutation).type).toBe("pr_merge")
      expect(JSON.parse(pending[2]!.mutation).type).toBe("pr_review")
      expect(JSON.parse(pending[2]!.mutation).reviewEvent).toBe("APPROVE")
    } finally {
      store.close()
    }
  })

  test("mutations are isolated per repo", () => {
    const store = createStore()
    try {
      store.queueMutation("owner/repo-a", { type: "close", number: 1 })
      store.queueMutation("owner/repo-b", { type: "close", number: 2 })
      expect(store.pendingCount("owner/repo-a")).toBe(1)
      expect(store.pendingCount("owner/repo-b")).toBe(1)
      expect(store.getPendingMutations("owner/repo-a")[0]!.id).not.toBe(
        store.getPendingMutations("owner/repo-b")[0]!.id
      )
    } finally {
      store.close()
    }
  })
})

describe("Pull request storage", () => {
  test("upserts and lists PRs within TTL", () => {
    const store = createStore()
    try {
      const prs = [
        { number: 10, title: "Feature A", headRefName: "feat-a" },
        { number: 11, title: "Feature B", headRefName: "feat-b" },
      ]
      store.upsertPullRequests("owner/repo", prs)
      const result = store.listPullRequests<{ number: number; title: string }>("owner/repo")
      expect(result).toHaveLength(2)
      expect(result.map((r) => r.number).sort()).toEqual([10, 11])
    } finally {
      store.close()
    }
  })

  test("getPullRequest returns a single cached PR", () => {
    const store = createStore()
    try {
      store.upsertPullRequests("owner/repo", [{ number: 42, title: "The PR" }])
      const pr = store.getPullRequest<{ number: number; title: string }>("owner/repo", 42)
      expect(pr).not.toBeNull()
      expect(pr!.title).toBe("The PR")
    } finally {
      store.close()
    }
  })

  test("getPullRequest returns null for missing PR", () => {
    const store = createStore()
    try {
      expect(store.getPullRequest("owner/repo", 999)).toBeNull()
    } finally {
      store.close()
    }
  })

  test("removePullRequest deletes from cache", () => {
    const store = createStore()
    try {
      store.upsertPullRequests("owner/repo", [
        { number: 1, title: "Keep" },
        { number: 2, title: "Remove" },
      ])
      store.removePullRequest("owner/repo", 2)
      const result = store.listPullRequests<{ number: number }>("owner/repo")
      expect(result).toHaveLength(1)
      expect(result[0]!.number).toBe(1)
    } finally {
      store.close()
    }
  })

  test("upsert replaces existing PR data", () => {
    const store = createStore()
    try {
      store.upsertPullRequests("owner/repo", [{ number: 1, title: "Original" }])
      store.upsertPullRequests("owner/repo", [{ number: 1, title: "Updated" }])
      const pr = store.getPullRequest<{ title: string }>("owner/repo", 1)
      expect(pr!.title).toBe("Updated")
    } finally {
      store.close()
    }
  })

  test("respects TTL — expired PRs are excluded", () => {
    const store = createStore()
    try {
      store.upsertPullRequests("owner/repo", [{ number: 1, title: "Old" }])
      const result = store.listPullRequests("owner/repo", 0)
      expect(result).toHaveLength(0)
    } finally {
      store.close()
    }
  })
})

describe("CI status storage", () => {
  test("upserts and lists CI statuses within TTL", () => {
    const store = createStore()
    try {
      const statuses = [
        { sha: "abc123", status: "completed", conclusion: "success", run_id: 100 },
        { sha: "def456", status: "in_progress", conclusion: null, run_id: 101 },
      ]
      store.upsertCiStatuses("owner/repo", statuses)
      const result = store.listCiStatuses<{ sha: string; status: string }>("owner/repo")
      expect(result).toHaveLength(2)
      expect(result.map((r) => r.sha).sort()).toEqual(["abc123", "def456"])
    } finally {
      store.close()
    }
  })

  test("getCiStatus returns status for a specific SHA", () => {
    const store = createStore()
    try {
      store.upsertCiStatuses("owner/repo", [
        { sha: "abc123", status: "completed", conclusion: "success" },
      ])
      const ci = store.getCiStatus<{ sha: string; conclusion: string }>("owner/repo", "abc123")
      expect(ci).not.toBeNull()
      expect(ci!.conclusion).toBe("success")
    } finally {
      store.close()
    }
  })

  test("getCiStatus returns null for missing SHA", () => {
    const store = createStore()
    try {
      expect(store.getCiStatus("owner/repo", "nonexistent")).toBeNull()
    } finally {
      store.close()
    }
  })

  test("removeCiStatus deletes from cache", () => {
    const store = createStore()
    try {
      store.upsertCiStatuses("owner/repo", [
        { sha: "abc123", status: "completed", conclusion: "success" },
        { sha: "def456", status: "completed", conclusion: "failure" },
      ])
      store.removeCiStatus("owner/repo", "def456")
      const result = store.listCiStatuses<{ sha: string }>("owner/repo")
      expect(result).toHaveLength(1)
      expect(result[0]!.sha).toBe("abc123")
    } finally {
      store.close()
    }
  })

  test("upsert replaces existing CI status data", () => {
    const store = createStore()
    try {
      store.upsertCiStatuses("owner/repo", [
        { sha: "abc123", status: "in_progress", conclusion: null },
      ])
      store.upsertCiStatuses("owner/repo", [
        { sha: "abc123", status: "completed", conclusion: "success" },
      ])
      const ci = store.getCiStatus<{ status: string; conclusion: string }>("owner/repo", "abc123")
      expect(ci!.status).toBe("completed")
      expect(ci!.conclusion).toBe("success")
    } finally {
      store.close()
    }
  })

  test("respects TTL — expired CI statuses are excluded", () => {
    const store = createStore()
    try {
      store.upsertCiStatuses("owner/repo", [{ sha: "abc123", status: "completed" }])
      const result = store.listCiStatuses("owner/repo", 0)
      expect(result).toHaveLength(0)
    } finally {
      store.close()
    }
  })
})

describe("Cross-repo isolation", () => {
  test("issues from different repos do not mix", () => {
    const store = createStore()
    try {
      store.upsertIssues("owner/alpha", [{ number: 1, title: "Alpha issue" }])
      store.upsertIssues("owner/beta", [{ number: 1, title: "Beta issue" }])
      const alpha = store.getIssue<{ title: string }>("owner/alpha", 1)
      const beta = store.getIssue<{ title: string }>("owner/beta", 1)
      expect(alpha!.title).toBe("Alpha issue")
      expect(beta!.title).toBe("Beta issue")
    } finally {
      store.close()
    }
  })

  test("PRs from different repos do not mix", () => {
    const store = createStore()
    try {
      store.upsertPullRequests("owner/alpha", [{ number: 1, title: "Alpha PR" }])
      store.upsertPullRequests("owner/beta", [{ number: 1, title: "Beta PR" }])
      const alpha = store.getPullRequest<{ title: string }>("owner/alpha", 1)
      const beta = store.getPullRequest<{ title: string }>("owner/beta", 1)
      expect(alpha!.title).toBe("Alpha PR")
      expect(beta!.title).toBe("Beta PR")
    } finally {
      store.close()
    }
  })

  test("CI statuses from different repos do not mix", () => {
    const store = createStore()
    try {
      store.upsertCiStatuses("owner/alpha", [{ sha: "abc", conclusion: "success" }])
      store.upsertCiStatuses("owner/beta", [{ sha: "abc", conclusion: "failure" }])
      const alpha = store.getCiStatus<{ conclusion: string }>("owner/alpha", "abc")
      const beta = store.getCiStatus<{ conclusion: string }>("owner/beta", "abc")
      expect(alpha!.conclusion).toBe("success")
      expect(beta!.conclusion).toBe("failure")
    } finally {
      store.close()
    }
  })
})

describe("Session commit tracking", () => {
  test("records the latest commit timestamp for a project/session pair", () => {
    const store = createStore()
    try {
      const projectKey = "-Users-me-work-repo"
      const sessionId = "session-a"

      expect(store.getLastSessionCommitAt(projectKey, sessionId)).toBeNull()

      store.recordSessionCommit(projectKey, sessionId, 1000)
      expect(store.getLastSessionCommitAt(projectKey, sessionId)).toBe(1000)

      const record = store.getSessionCommitRecord(projectKey, sessionId)
      expect(record).not.toBeNull()
      expect(record).toMatchObject({
        project_key: projectKey,
        session_id: sessionId,
        last_commit_at: 1000,
      })
      expect(record!.updated_at).toBeGreaterThanOrEqual(1000)
    } finally {
      store.close()
    }
  })

  test("keeps the latest timestamp and isolates projects and sessions", () => {
    const store = createStore()
    try {
      store.recordSessionCommit("project-a", "session-a", 2000)
      store.recordSessionCommit("project-a", "session-a", 1500)
      store.recordSessionCommit("project-a", "session-b", 3000)
      store.recordSessionCommit("project-b", "session-a", 4000)

      expect(store.getLastSessionCommitAt("project-a", "session-a")).toBe(2000)
      expect(store.getLastSessionCommitAt("project-a", "session-b")).toBe(3000)
      expect(store.getLastSessionCommitAt("project-b", "session-a")).toBe(4000)
      expect(store.getLastSessionCommitAt("project-b", "session-b")).toBeNull()
    } finally {
      store.close()
    }
  })
})

describe("Session edit tracking", () => {
  test("records and lists file edits for a project/session pair", () => {
    const store = createStore()
    try {
      const projectKey = "-Users-me-work-repo"
      const sessionId = "session-a"

      expect(store.listSessionEdits(projectKey, sessionId)).toHaveLength(0)

      store.recordSessionEdit(projectKey, sessionId, "/path/to/file1.ts", 1000)
      store.recordSessionEdit(projectKey, sessionId, "/path/to/file2.ts", 2000)

      const edits = store.listSessionEdits(projectKey, sessionId)
      expect(edits).toHaveLength(2)
      expect(edits[0]).toEqual({ file_path: "/path/to/file1.ts", updated_at: 1000 })
      expect(edits[1]).toEqual({ file_path: "/path/to/file2.ts", updated_at: 2000 })
    } finally {
      store.close()
    }
  })

  test("isolates edits by project and session", () => {
    const store = createStore()
    try {
      store.recordSessionEdit("project-a", "session-a", "/file1.ts", 1000)
      store.recordSessionEdit("project-a", "session-b", "/file2.ts", 2000)
      store.recordSessionEdit("project-b", "session-a", "/file3.ts", 3000)

      expect(store.listSessionEdits("project-a", "session-a")).toHaveLength(1)
      expect(store.listSessionEdits("project-a", "session-b")).toHaveLength(1)
      expect(store.listSessionEdits("project-b", "session-a")).toHaveLength(1)
      expect(store.listSessionEdits("project-b", "session-b")).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  test("updates timestamp for the same file in the same session", () => {
    const store = createStore()
    try {
      store.recordSessionEdit("project-a", "session-a", "/file1.ts", 1000)
      store.recordSessionEdit("project-a", "session-a", "/file1.ts", 2000)

      const edits = store.listSessionEdits("project-a", "session-a")
      expect(edits).toHaveLength(1)
      expect(edits[0]!.updated_at).toBe(2000)
    } finally {
      store.close()
    }
  })

  test("lists other sessions that touched the same file, newest first", () => {
    const store = createStore()
    try {
      store.recordSessionEdit("project-a", "session-a", "/shared.ts", 1000)
      store.recordSessionEdit("project-a", "session-b", "/shared.ts", 3000)
      store.recordSessionEdit("project-a", "session-c", "/shared.ts", 2000)
      store.recordSessionEdit("project-b", "session-d", "/shared.ts", 4000)

      const editors = store.listOtherSessionEditors("project-a", "session-a", "/shared.ts")
      expect(editors).toEqual([
        { session_id: "session-b", updated_at: 3000 },
        { session_id: "session-c", updated_at: 2000 },
      ])
    } finally {
      store.close()
    }
  })

  test("filters other-session editors by the since cutoff", () => {
    const store = createStore()
    try {
      store.recordSessionEdit("project-a", "session-b", "/shared.ts", 1000)
      store.recordSessionEdit("project-a", "session-c", "/shared.ts", 5000)

      const editors = store.listOtherSessionEditors("project-a", "session-a", "/shared.ts", 2000)
      expect(editors).toHaveLength(1)
      expect(editors[0]!.session_id).toBe("session-c")
    } finally {
      store.close()
    }
  })

  test("lists project-wide edits from other sessions only", () => {
    const store = createStore()
    try {
      store.recordSessionEdit("project-a", "session-a", "/mine.ts", 4000)
      store.recordSessionEdit("project-a", "session-b", "/theirs.ts", 3000)
      store.recordSessionEdit("project-a", "session-b", "/stale.ts", 500)
      store.recordSessionEdit("project-b", "session-c", "/elsewhere.ts", 9000)

      const edits = store.listOtherSessionEdits("project-a", "session-a", 1000)
      expect(edits).toEqual([
        { session_id: "session-b", file_path: "/theirs.ts", updated_at: 3000 },
      ])
    } finally {
      store.close()
    }
  })
})

describe("replayPendingMutations", () => {
  test("discards mutations that exceed max attempts", async () => {
    const store = createStore()
    try {
      store.queueMutation("owner/repo", { type: "close", number: 999 })
      const pending = store.getPendingMutations("owner/repo")
      for (let i = 0; i < 5; i++) {
        store.markAttempted(pending[0]!.id)
      }
      const result = await replayPendingMutations("owner/repo", "/tmp", store)
      expect(result.discarded).toBe(1)
      expect(result.replayed).toBe(0)
      expect(result.failed).toBe(0)
      expect(store.pendingCount("owner/repo")).toBe(0)
    } finally {
      store.close()
    }
  })

  test("returns zeros when no pending mutations exist", async () => {
    const store = createStore()
    try {
      const result = await replayPendingMutations("owner/repo", "/tmp", store)
      expect(result.replayed).toBe(0)
      expect(result.failed).toBe(0)
      expect(result.discarded).toBe(0)
    } finally {
      store.close()
    }
  })

  test("bumps attempt count on failed replay", async () => {
    const store = createStore()
    const releaseMutex = await lockBunSpawn()
    const originalSpawn = Bun.spawn
    // @ts-expect-error - Mocking Bun.spawn
    Bun.spawn = () => {
      const exited = new Promise<void>((resolve) => resolve())
      return {
        exited,
        exitCode: 1,
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(""))
            c.close()
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("mock failure"))
            c.close()
          },
        }),
      }
    }
    try {
      store.queueMutation("owner/repo", { type: "close", number: 999999 })
      const result = await replayPendingMutations("owner/repo", "/tmp", store)
      expect(result.failed).toBe(1)
      expect(result.replayed).toBe(0)
      const after = store.getPendingMutations("owner/repo")
      expect(after).toHaveLength(1)
      expect(after[0]!.attempts).toBe(1)
    } finally {
      Bun.spawn = originalSpawn
      store.close()
      releaseMutex()
    }
  })

  test("removes closed issue from cache after successful replay", async () => {
    const store = createStore()
    try {
      store.upsertIssues("owner/repo", [{ number: 42, title: "Test" }])
      store.queueMutation("owner/repo", { type: "close", number: 42 })
      const pending = store.getPendingMutations("owner/repo")
      for (let i = 0; i < 5; i++) {
        store.markAttempted(pending[0]!.id)
      }
      await replayPendingMutations("owner/repo", "/tmp", store)
      expect(store.pendingCount("owner/repo")).toBe(0)
    } finally {
      store.close()
    }
  })

  test("processes multiple issues in parallel with a limit", async () => {
    const store = createStore()
    const releaseMutex = await lockBunSpawn()
    const originalSpawn = Bun.spawn
    let inFlight = 0
    let maxInFlight = 0
    const concurrency = 2
    // Manually-controlled process exits — deterministic alternative to setTimeout.
    // Each Bun.spawn pushes a resolver; the test calls them explicitly to control timing.
    const releaseProcess: Array<() => void> = []

    // @ts-expect-error - Mocking Bun.spawn
    Bun.spawn = () => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      // Push the release function inside the executor so it is guaranteed to be
      // defined at the point of push — avoids any ambiguity about executor timing.
      const exited = new Promise<void>((resolve) => {
        releaseProcess.push(() => {
          inFlight--
          resolve()
        })
      })
      return {
        exited,
        exitCode: 0,
        stdout: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(""))
            controller.close()
          },
        }),
        stderr: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(""))
            controller.close()
          },
        }),
      }
    }

    // Yield to the microtask queue at least once, then until condition is true.
    // Yielding first ensures pending microtask chains (e.g. worker resumption after
    // exited resolves → next Bun.spawn) complete before the condition is evaluated.
    async function drainUntil(condition: () => boolean, maxTicks = 50): Promise<void> {
      for (let i = 0; i < maxTicks; i++) {
        await Promise.resolve()
        if (condition()) break
      }
    }

    try {
      for (let i = 1; i <= 5; i++) {
        store.queueMutation("owner/repo", { type: "close", number: i })
      }

      const replayPromise = replayPendingMutations("owner/repo", "/tmp", store, concurrency)

      // Wait for the pool to fill up to the concurrency limit.
      await drainUntil(() => releaseProcess.length >= concurrency)
      expect(releaseProcess.length).toBe(concurrency)
      expect(inFlight).toBe(concurrency)

      // Release processes one at a time; after each release a new spawn should occur
      // (up to the pool limit), so inFlight must never exceed concurrency.
      for (let released = 0; released < 5; released++) {
        releaseProcess[released]!()
        await drainUntil(
          // Wait for the next spawn (which happens several hops after release),
          // or for all work to be done. The initial pool has `concurrency` spawns,
          // so after N releases the total should exceed N + concurrency.
          () => releaseProcess.length > released + concurrency || inFlight === 0
        )
        expect(inFlight).toBeLessThanOrEqual(concurrency)
      }

      const result = await replayPromise
      expect(result.replayed).toBe(5)
      expect(maxInFlight).toBe(concurrency)
      expect(maxInFlight).toBeGreaterThan(1)
    } finally {
      Bun.spawn = originalSpawn
      store.close()
      releaseMutex()
    }
  })

  test("preserves ordering for mutations targeting the same issue", async () => {
    const store = createStore()
    const releaseMutex = await lockBunSpawn()
    const originalSpawn = Bun.spawn
    const sequence: number[] = []

    // @ts-expect-error - Mocking Bun.spawn
    Bun.spawn = (args: string[]) => {
      // Extract issue number and action from args
      // Args: ["gh", "issue", "comment"|"close", num, ...]
      const num = parseInt(args[3] ?? "0", 10)
      sequence.push(num)

      return {
        exited: Promise.resolve(),
        exitCode: 0,
        stdout: new ReadableStream({
          start(controller) {
            controller.close()
          },
        }),
        stderr: new ReadableStream({
          start(controller) {
            controller.close()
          },
        }),
      }
    }

    try {
      // Issue 1: comment then close
      store.queueMutation("owner/repo", { type: "comment", number: 1, body: "Closing soon" })
      store.queueMutation("owner/repo", { type: "close", number: 1 })
      // Issue 2: close only
      store.queueMutation("owner/repo", { type: "close", number: 2 })

      await replayPendingMutations("owner/repo", "/tmp", store, 5)

      // Verify that for issue 1, comment came before close if they appear in sequence
      // Since they are handled by the same worker, they are guaranteed to be in order.
      // We just need to check the relative order of mutations for the same issue.
      const issue1Events = sequence.filter((n) => n === 1)
      expect(issue1Events).toEqual([1, 1]) // Two events for issue 1
    } finally {
      Bun.spawn = originalSpawn
      store.close()
      releaseMutex()
    }
  })

  test("leaves mutation queued with unchanged attempt count when cancelled via AbortSignal", async () => {
    const store = createStore()
    try {
      store.queueMutation("owner/repo", { type: "close", number: 42 })
      const pendingBefore = store.getPendingMutations("owner/repo")
      expect(pendingBefore).toHaveLength(1)
      expect(pendingBefore[0]!.attempts).toBe(0)

      const controller = new AbortController()
      controller.abort()

      const result = await replayPendingMutations("owner/repo", "/tmp", store, 5, controller.signal)
      expect(result.replayed).toBe(0)
      expect(result.failed).toBe(0)
      expect(result.discarded).toBe(0)

      const pendingAfter = store.getPendingMutations("owner/repo")
      expect(pendingAfter).toHaveLength(1)
      expect(pendingAfter[0]!.attempts).toBe(0)
      expect(pendingAfter[0]!.id).toBe(pendingBefore[0]!.id)
    } finally {
      store.close()
    }
  })
})

describe("syncUpstreamState", () => {
  test("prefers REST API queries before gh graphql-backed list commands", async () => {
    const store = createStore()
    const releaseMutex = await lockBunSpawn()
    const originalSpawn = Bun.spawn
    const calls: string[][] = []

    // @ts-expect-error - Mocking Bun.spawn
    Bun.spawn = (args: string[]) => {
      calls.push(args)

      if (args[0] !== "gh" || args[1] !== "api") {
        return createMockSpawnResult("", "unexpected non-REST command", 1)
      }

      const endpoint = args.find((arg, index) => index > 1 && !arg.startsWith("-")) ?? ""
      if (endpoint.startsWith("repos/{owner}/{repo}/issues?state=open")) {
        return createMockSpawnResult(
          JSON.stringify([
            {
              number: 101,
              title: "REST issue",
              state: "open",
              updated_at: "2024-06-01T00:00:00Z",
              user: { login: "alice" },
              assignees: [],
              labels: [],
            },
          ])
        )
      }
      if (endpoint.startsWith("repos/{owner}/{repo}/pulls?state=open")) {
        return createMockSpawnResult(
          JSON.stringify([
            {
              number: 202,
              title: "REST pr",
              state: "open",
              html_url: "https://github.com/owner/repo/pull/202",
              created_at: "2024-05-01T00:00:00Z",
              updated_at: "2024-06-02T00:00:00Z",
              user: { login: "bob" },
              head: { ref: "feature/rest-primary" },
            },
          ])
        )
      }
      if (endpoint.startsWith("repos/{owner}/{repo}/actions/runs?per_page=20")) {
        return createMockSpawnResult(JSON.stringify({ workflow_runs: [] }))
      }
      if (endpoint.startsWith("repos/{owner}/{repo}/issues?state=closed")) {
        return createMockSpawnResult(JSON.stringify([]))
      }
      if (endpoint.startsWith("repos/{owner}/{repo}/pulls?state=closed")) {
        return createMockSpawnResult(JSON.stringify([]))
      }
      if (endpoint.startsWith("repos/{owner}/{repo}/labels")) {
        return createMockSpawnResult(
          JSON.stringify([{ name: "bug", color: "d73a4a", description: "Something isn't working" }])
        )
      }
      if (endpoint.startsWith("repos/{owner}/{repo}/milestones")) {
        return createMockSpawnResult(JSON.stringify([]))
      }

      return createMockSpawnResult("", `unexpected endpoint: ${endpoint}`, 1)
    }

    try {
      const result = await syncUpstreamState("owner/repo", "/tmp", { store })

      expect(result.issues.upserted).toBe(1)
      expect(result.pullRequests.upserted).toBe(1)
      expect(result.ciStatuses.upserted).toBe(0)
      expect(result.labels.upserted).toBe(1)
      // The initial batch calls (issues, PRs, runs, labels, milestones) should use REST API
      const restCalls = calls.filter((args) => args[0] === "gh" && args[1] === "api")
      expect(restCalls.length).toBeGreaterThanOrEqual(7) // 5 original + labels + milestones
      expect(store.getIssue<{ title: string }>("owner/repo", 101)?.title).toBe("REST issue")
      expect(store.getPullRequest<{ title: string }>("owner/repo", 202)?.title).toBe("REST pr")
    } finally {
      Bun.spawn = originalSpawn
      store.close()
      releaseMutex()
    }
  })

  test("refuses to sync when repo does not match the cwd origin slug (#711)", async () => {
    const store = createStore()
    const releaseMutex = await lockBunSpawn()
    const originalSpawn = Bun.spawn
    const ghFetchCalls: string[][] = []

    // Record any gh fetch spawned by the default client. The git client binds the real
    // spawn in the test preload (unaffected by this mock), so getRepoSlug still resolves
    // the real origin.
    // @ts-expect-error - Mocking Bun.spawn
    Bun.spawn = (args: string[]) => {
      if (args[0] === "gh") ghFetchCalls.push(args)
      return createMockSpawnResult("", "unexpected fetch during refused sync", 1)
    }

    try {
      // process.cwd() is the swiz checkout (origin mherod/swiz); target a different repo.
      const result = await syncUpstreamState("attacker/other-repo", process.cwd(), { store })

      // The guard itself fired: without this, a git query that fails under the mock
      // reads as "no origin" and the sync proceeds.
      expect(result.refused?.targetRepo).toBe("attacker/other-repo")
      // No fetch was issued and nothing was written under the mismatched key.
      expect(ghFetchCalls).toHaveLength(0)
      expect(result.issues.upserted).toBe(0)
      expect(result.pullRequests.upserted).toBe(0)
      expect(store.listIssues("attacker/other-repo")).toHaveLength(0)
    } finally {
      Bun.spawn = originalSpawn
      store.close()
      releaseMutex()
    }
  })
})

describe("ghListToRestFallback", () => {
  test("maps issue list args to REST issues endpoint", () => {
    const mapping = ghListToRestFallback(["issue", "list", "--state", "open", "--json", "number"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("/issues")
    expect(mapping!.endpoint).toContain("state=open")
  })

  test("maps closed issue list args to closed REST issues endpoint", () => {
    const mapping = ghListToRestFallback(["issue", "list", "--state", "closed", "--json", "number"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("/issues")
    expect(mapping!.endpoint).toContain("state=closed")
  })

  test("maps pr list args to REST pulls endpoint", () => {
    const mapping = ghListToRestFallback(["pr", "list", "--state", "open", "--json", "number"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("/pulls")
    expect(mapping!.endpoint).toContain("state=open")
  })

  test("maps closed pr list args to closed REST pulls endpoint", () => {
    const mapping = ghListToRestFallback(["pr", "list", "--state", "closed", "--json", "number"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("/pulls")
    expect(mapping!.endpoint).toContain("state=closed")
  })

  test("issue list fallback respects --limit", () => {
    const mapping = ghListToRestFallback(["issue", "list", "--state", "open", "--limit", "30"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("per_page=30")
  })

  test("normalize converts REST issue shape to gh CLI shape and filters PRs", () => {
    const mapping = ghListToRestFallback(["issue", "list"])!
    const raw = [
      {
        number: 42,
        title: "Bug",
        state: "open",
        updated_at: "2024-06-01T00:00:00Z",
        user: { login: "alice" },
        assignees: [{ login: "bob" }],
        labels: [{ name: "bug", color: "d73a4a", description: "Something is broken" }],
      },
      {
        number: 99,
        title: "PR masquerading as issue",
        state: "open",
        updated_at: "2024-06-02T00:00:00Z",
        user: { login: "carol" },
        pull_request: { url: "https://api.github.com/repos/owner/repo/pulls/99" },
      },
    ]
    const result = mapping.normalize!(raw) as Array<Record<string, any>>
    expect(result).toHaveLength(1)
    expect(result[0]!.number).toBe(42)
    expect(result[0]!.updatedAt).toBe("2024-06-01T00:00:00Z")
    expect(result[0]!.author).toEqual({ login: "alice" })
    expect(result[0]!.assignees).toEqual([{ login: "bob" }])
    expect(result[0]!.labels).toEqual([
      { name: "bug", color: "d73a4a", description: "Something is broken" },
    ])
  })

  test("normalize converts REST pr shape to gh CLI shape", () => {
    const mapping = ghListToRestFallback(["pr", "list"])!
    const raw = [
      {
        number: 7,
        title: "Feature",
        state: "open",
        html_url: "https://github.com/owner/repo/pull/7",
        created_at: "2024-01-01T00:00:00Z",
        updated_at: "2024-06-01T00:00:00Z",
        user: { login: "alice" },
        head: { ref: "feature-branch" },
        mergeable: true,
      },
    ]
    const result = mapping.normalize!(raw) as Array<Record<string, any>>
    expect(result).toHaveLength(1)
    expect(result[0]!.number).toBe(7)
    expect(result[0]!.headRefName).toBe("feature-branch")
    expect(result[0]!.author).toEqual({ login: "alice" })
    expect(result[0]!.mergeable).toBe("MERGEABLE")
    expect(result[0]!.reviewDecision).toBe("")
    expect(result[0]!.statusCheckRollup).toEqual([])
    expect(result[0]!.createdAt).toBe("2024-01-01T00:00:00Z")
    expect(result[0]!.updatedAt).toBe("2024-06-01T00:00:00Z")
  })

  test("maps run list args to REST actions/runs endpoint with branch and limit parameters", () => {
    const branchMapping = ghListToRestFallback([
      "run",
      "list",
      "--branch",
      "feature/foo",
      "--limit",
      "10",
      "--json",
      "headSha,databaseId",
    ])
    expect(branchMapping).not.toBeNull()
    expect(branchMapping!.endpoint).toBe(
      "repos/{owner}/{repo}/actions/runs?branch=feature%2Ffoo&per_page=10"
    )
    expect(branchMapping!.normalize).toBeTypeOf("function")

    const nestedBranchMapping = ghListToRestFallback([
      "run",
      "list",
      "--branch",
      "feature/slash/nested",
      "--limit",
      "50",
    ])
    expect(nestedBranchMapping).not.toBeNull()
    expect(nestedBranchMapping!.endpoint).toBe(
      "repos/{owner}/{repo}/actions/runs?branch=feature%2Fslash%2Fnested&per_page=50"
    )

    const defaultMapping = ghListToRestFallback(["run", "list"])
    expect(defaultMapping).not.toBeNull()
    expect(defaultMapping!.endpoint).toBe("repos/{owner}/{repo}/actions/runs?per_page=20")

    const invalidLimitMapping = ghListToRestFallback(["run", "list", "--limit", "invalid"])
    expect(invalidLimitMapping).not.toBeNull()
    expect(invalidLimitMapping!.endpoint).toBe("repos/{owner}/{repo}/actions/runs?per_page=20")
  })

  test("normalize converts REST run shape to gh CLI shape", () => {
    const mapping = ghListToRestFallback(["run", "list"])!
    const raw = {
      workflow_runs: [
        {
          head_sha: "abc123",
          id: 999,
          status: "completed",
          conclusion: "success",
          html_url: "https://example.com",
        },
      ],
    }
    const result = mapping.normalize!(raw) as Array<{
      headSha: string
      databaseId: number
      conclusion: string
    }>
    expect(result).toHaveLength(1)
    expect(result[0]!.headSha).toBe("abc123")
    expect(result[0]!.databaseId).toBe(999)
    expect(result[0]!.conclusion).toBe("success")
  })

  test("normalize handles null conclusion from REST", () => {
    const mapping = ghListToRestFallback(["run", "list"])!
    const raw = {
      workflow_runs: [
        { head_sha: "def456", id: 100, status: "in_progress", conclusion: null, html_url: "" },
      ],
    }
    const result = mapping.normalize!(raw) as Array<{ conclusion: string }>
    expect(result[0]!.conclusion).toBe("")
  })

  test("maps release list args to REST releases endpoint with normalize", () => {
    const mapping = ghListToRestFallback(["release", "list"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("/releases")
    expect(mapping!.normalize).toBeTypeOf("function")
  })

  test("normalize converts REST release shape to gh CLI shape", () => {
    const mapping = ghListToRestFallback(["release", "list"])!
    const raw = [
      {
        tag_name: "v1.2.3",
        name: "Release 1.2.3",
        draft: false,
        prerelease: false,
        published_at: "2024-01-01T00:00:00Z",
        created_at: "2024-01-01T00:00:00Z",
      },
    ]
    const result = mapping.normalize!(raw) as Array<Record<string, any>>
    expect(result[0]!.tagName).toBe("v1.2.3")
    expect(result[0]!.isDraft).toBe(false)
    expect(result[0]!.isPrerelease).toBe(false)
    expect(result[0]!.publishedAt).toBe("2024-01-01T00:00:00Z")
  })

  test("normalize handles null published_at in release by falling back to created_at", () => {
    const mapping = ghListToRestFallback(["release", "list"])!
    const raw = [
      {
        tag_name: "v0.1.0",
        name: "Draft",
        draft: true,
        prerelease: true,
        published_at: null,
        created_at: "2023-06-15T12:00:00Z",
      },
    ]
    const result = mapping.normalize!(raw) as Array<Record<string, any>>
    expect(result[0]!.publishedAt).toBe("2023-06-15T12:00:00Z")
    expect(result[0]!.isDraft).toBe(true)
  })

  test("maps label list args to REST labels endpoint without normalize", () => {
    const mapping = ghListToRestFallback(["label", "list"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("/labels")
    expect(mapping!.normalize).toBeUndefined()
  })

  test("maps milestone list args to REST milestones endpoint with normalize", () => {
    const mapping = ghListToRestFallback(["milestone", "list"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("/milestones")
    expect(mapping!.normalize).toBeTypeOf("function")
  })

  test("normalize converts REST milestone shape to gh CLI shape", () => {
    const mapping = ghListToRestFallback(["milestone", "list"])!
    const raw = [
      {
        number: 3,
        title: "v2.0",
        description: "Major release",
        state: "open",
        due_on: "2024-12-31T00:00:00Z",
        open_issues: 5,
        closed_issues: 10,
      },
    ]
    const result = mapping.normalize!(raw) as Array<Record<string, any>>
    expect(result[0]!.number).toBe(3)
    expect(result[0]!.title).toBe("v2.0")
    expect(result[0]!.dueOn).toBe("2024-12-31T00:00:00Z")
    expect(result[0]!.openIssues).toBe(5)
    expect(result[0]!.closedIssues).toBe(10)
  })

  test("normalize handles null due_on in milestone", () => {
    const mapping = ghListToRestFallback(["milestone", "list"])!
    const raw = [
      {
        number: 1,
        title: "No due date",
        description: null,
        state: "open",
        due_on: null,
        open_issues: 0,
        closed_issues: 0,
      },
    ]
    const result = mapping.normalize!(raw) as Array<Record<string, any>>
    expect(result[0]!.dueOn).toBeNull()
    expect(result[0]!.description).toBe("")
  })

  test("maps repo list args to REST user/repos endpoint with normalize", () => {
    const mapping = ghListToRestFallback(["repo", "list"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("user/repos")
    expect(mapping!.normalize).toBeTypeOf("function")
  })

  test("normalize converts REST repo shape to gh CLI shape", () => {
    const mapping = ghListToRestFallback(["repo", "list"])!
    const raw = [
      {
        name: "my-repo",
        full_name: "owner/my-repo",
        description: "A test repo",
        private: false,
        html_url: "https://github.com/owner/my-repo",
      },
    ]
    const result = mapping.normalize!(raw) as Array<Record<string, any>>
    expect(result[0]!.name).toBe("my-repo")
    expect(result[0]!.nameWithOwner).toBe("owner/my-repo")
    expect(result[0]!.isPrivate).toBe(false)
    expect(result[0]!.url).toBe("https://github.com/owner/my-repo")
  })

  test("normalize handles null description in repo", () => {
    const mapping = ghListToRestFallback(["repo", "list"])!
    const raw = [
      { name: "bare", full_name: "owner/bare", description: null, private: true, html_url: "" },
    ]
    const result = mapping.normalize!(raw) as Array<Record<string, any>>
    expect(result[0]!.description).toBe("")
    expect(result[0]!.isPrivate).toBe(true)
  })

  test("maps workflow list args to REST actions/workflows endpoint with normalize", () => {
    const mapping = ghListToRestFallback(["workflow", "list"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("actions/workflows")
    expect(mapping!.normalize).toBeTypeOf("function")
  })

  test("normalize converts REST workflow shape to gh CLI shape", () => {
    const mapping = ghListToRestFallback(["workflow", "list"])!
    const raw = {
      workflows: [{ id: 1, name: "CI", path: ".github/workflows/ci.yml", state: "active" }],
    }
    const result = mapping.normalize!(raw) as Array<Record<string, any>>
    expect(result[0]!.id).toBe(1)
    expect(result[0]!.name).toBe("CI")
    expect(result[0]!.path).toBe(".github/workflows/ci.yml")
    expect(result[0]!.state).toBe("active")
  })

  test("normalize handles missing workflows array in workflow list", () => {
    const mapping = ghListToRestFallback(["workflow", "list"])!
    const result = mapping.normalize!({}) as unknown[]
    expect(result).toEqual([])
  })

  test("maps secret list args to REST actions/secrets endpoint with normalize", () => {
    const mapping = ghListToRestFallback(["secret", "list"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("actions/secrets")
    expect(mapping!.normalize).toBeTypeOf("function")
  })

  test("normalize converts REST secret shape to gh CLI shape", () => {
    const mapping = ghListToRestFallback(["secret", "list"])!
    const raw = {
      secrets: [
        { name: "TOKEN", created_at: "2024-01-01T00:00:00Z", updated_at: "2024-06-01T00:00:00Z" },
      ],
    }
    const result = mapping.normalize!(raw) as Array<Record<string, any>>
    expect(result[0]!.name).toBe("TOKEN")
    expect(result[0]!.createdAt).toBe("2024-01-01T00:00:00Z")
    expect(result[0]!.updatedAt).toBe("2024-06-01T00:00:00Z")
  })

  test("maps variable list args to REST actions/variables endpoint with normalize", () => {
    const mapping = ghListToRestFallback(["variable", "list"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("actions/variables")
    expect(mapping!.normalize).toBeTypeOf("function")
  })

  test("normalize converts REST variable shape to gh CLI shape", () => {
    const mapping = ghListToRestFallback(["variable", "list"])!
    const raw = {
      variables: [
        {
          name: "NODE_ENV",
          value: "production",
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-01-02T00:00:00Z",
        },
      ],
    }
    const result = mapping.normalize!(raw) as Array<Record<string, any>>
    expect(result[0]!.name).toBe("NODE_ENV")
    expect(result[0]!.value).toBe("production")
    expect(result[0]!.createdAt).toBe("2024-01-01T00:00:00Z")
  })

  test("maps environment list args to REST environments endpoint with normalize", () => {
    const mapping = ghListToRestFallback(["environment", "list"])
    expect(mapping).not.toBeNull()
    expect(mapping!.endpoint).toContain("/environments")
    expect(mapping!.normalize).toBeTypeOf("function")
  })

  test("normalize converts REST environment shape to gh CLI shape", () => {
    const mapping = ghListToRestFallback(["environment", "list"])!
    const raw = {
      environments: [
        {
          id: 42,
          name: "production",
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-06-01T00:00:00Z",
        },
      ],
    }
    const result = mapping.normalize!(raw) as Array<Record<string, any>>
    expect(result[0]!.id).toBe(42)
    expect(result[0]!.name).toBe("production")
    expect(result[0]!.createdAt).toBe("2024-01-01T00:00:00Z")
  })

  test("normalize handles missing environments array in environment list", () => {
    const mapping = ghListToRestFallback(["environment", "list"])!
    const result = mapping.normalize!({}) as unknown[]
    expect(result).toEqual([])
  })

  test("returns null for unrecognised commands", () => {
    expect(ghListToRestFallback(["status", "check"])).toBeNull()
    expect(ghListToRestFallback(["commit", "list"])).toBeNull()
    expect(ghListToRestFallback([])).toBeNull()
  })
})

describe("tryRestFallback ETag / 304 Caching", () => {
  test("stores ETag and payload from 200 response, then executes subsequent calls with If-None-Match header and returns cached payload on 304 status", async () => {
    const store = createStore()
    const releaseMutex = await lockBunSpawn()
    const originalSpawn = Bun.spawn
    const calls: string[][] = []
    const stats = { requests: 0, notModified: 0, writes: 0 }

    // @ts-expect-error - Mocking Bun.spawn
    Bun.spawn = (args: string[]) => {
      calls.push(args)

      const ifNoneMatch = args.indexOf("-H") !== -1 ? args[args.indexOf("-H") + 1] : null

      if (ifNoneMatch?.includes('If-None-Match: "etag-12345"')) {
        // Return 304 Not Modified status line and headers
        const stdoutWithHeaders = ["HTTP/1.1 304 Not Modified", 'ETag: "etag-12345"', "", ""].join(
          "\r\n"
        )
        return createMockSpawnResult(stdoutWithHeaders)
      } else {
        // Return 200 OK success status line and headers with the mock data
        const payload = JSON.stringify([
          {
            number: 101,
            title: "Mock Issue",
            state: "open",
            updated_at: "2024-06-01T00:00:00Z",
            user: { login: "alice" },
            assignees: [],
            labels: [],
          },
        ])
        const stdoutWithHeaders = [
          "HTTP/1.1 200 OK",
          'ETag: "etag-12345"',
          "Content-Type: application/json",
          "",
          payload,
        ].join("\r\n")
        return createMockSpawnResult(stdoutWithHeaders)
      }
    }

    try {
      const { tryRestFallback } = await import("./issue-store-rest-fallback.ts")

      // First call: Should perform query and cache ETags
      const res1 = await tryRestFallback<any[]>(["issue", "list"], "/tmp", store, stats)
      expect(res1).not.toBeNull()
      expect(res1![0]!.number).toBe(101)
      expect(res1![0]!.title).toBe("Mock Issue")

      // Verify that Bun.spawn was invoked without a "-H" and "If-None-Match" header
      const firstCall = calls[0]!
      expect(firstCall.join(" ")).not.toContain("If-None-Match")

      // We should have cached it in our store now
      const { getRepoSlug } = await import("./git-helpers.ts")
      const repo = (await getRepoSlug("/tmp")) ?? "unknown"
      const identityKey = JSON.stringify(["github.com", "fixture", "fixture@example.test"])
      const cached = store.getHttpCache(
        `${repo}\0${identityKey}`,
        "repos/{owner}/{repo}/issues?state=open&per_page=100"
      )
      expect(cached).not.toBeNull()
      expect(cached!.etag).toBe('"etag-12345"')

      // Second call: Should send If-None-Match header and get 304 hit, returning cached data
      const res2 = await tryRestFallback<any[]>(["issue", "list"], "/tmp", store, stats)
      expect(res2).not.toBeNull()
      expect(res2![0]!.number).toBe(101)
      expect(res2![0]!.title).toBe("Mock Issue")

      // Verify that Bun.spawn DID indeed send the If-None-Match header
      const secondCall = calls[1]!
      expect(secondCall.join(" ")).toContain("If-None-Match")
      expect(secondCall.join(" ")).toContain('"etag-12345"')
      expect(stats).toEqual({ requests: 2, notModified: 1, writes: 1 })
    } finally {
      Bun.spawn = originalSpawn
      store.close()
      releaseMutex()
    }
  })
})

describe("syncUpstreamState with mock GitHubClient", () => {
  test("uses injected GitHubClient instead of gh CLI", async () => {
    const store = createStore()
    const mockClient: GitHubClient = {
      listIssues: async (_cwd, state) => {
        if (state === "open") return [{ number: 1, title: "Mock issue", state: "open" }]
        return []
      },
      listPullRequests: async (_cwd, state) => {
        if (state === "open") return [{ number: 10, title: "Mock PR", state: "open" }]
        return []
      },
      listWorkflowRuns: async () => [],
      listIssueComments: async () => null,
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async () => null,
      getBranchProtection: async () => null,
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => null,
    }

    try {
      const result = await syncUpstreamState("test/repo", "/tmp", { store, client: mockClient })
      expect(result.issues.upserted).toBe(1)
      expect(result.pullRequests.upserted).toBe(1)
      expect(result.ciStatuses.upserted).toBe(0)
      expect(result.restCache).toEqual({ requests: 0, notModified: 0, writes: 0 })
      expect(store.getIssue<{ title: string }>("test/repo", 1)?.title).toBe("Mock issue")
      expect(store.getPullRequest<{ title: string }>("test/repo", 10)?.title).toBe("Mock PR")
      // A successful sync advances the freshness cursor (#715).
      expect(result.fetchOk).toBe(true)
      expect(store.getSyncCursor("test/repo", "last_synced")).not.toBeNull()
    } finally {
      store.close()
    }
  })

  test("handles null returns from GitHubClient gracefully", async () => {
    const store = createStore()
    const nullClient: GitHubClient = {
      listIssues: async () => null,
      listPullRequests: async () => null,
      listWorkflowRuns: async () => null,
      listIssueComments: async () => null,
      listLabels: async () => null,
      listMilestones: async () => null,
      listBranchWorkflowRuns: async () => null,
      getBranchProtection: async () => null,
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => null,
    }

    try {
      const result = await syncUpstreamState("test/repo", "/tmp", { store, client: nullClient })
      expect(result.issues.upserted).toBe(0)
      expect(result.pullRequests.upserted).toBe(0)
      expect(result.ciStatuses.upserted).toBe(0)
      // A fully-failed sync must not advance the freshness cursor (#715).
      expect(result.fetchOk).toBe(false)
      expect(store.getSyncCursor("test/repo", "last_synced")).toBeNull()
    } finally {
      store.close()
    }
  })

  test("closed issues/PRs remove stale rows from store", async () => {
    const store = createStore()
    // Pre-populate with issues that will be "closed"
    store.upsertIssues("test/repo", [
      { number: 1, title: "Open" },
      { number: 2, title: "Will close" },
    ])
    store.upsertPullRequests("test/repo", [
      { number: 10, title: "Open PR" },
      { number: 20, title: "Will merge" },
    ])

    const client: GitHubClient = {
      listIssues: async (_cwd, state) => {
        if (state === "open") return [{ number: 1, title: "Open" }]
        return [{ number: 2 }] // closed
      },
      listPullRequests: async (_cwd, state) => {
        if (state === "open") return [{ number: 10, title: "Open PR" }]
        return [{ number: 20 }] // closed
      },
      listWorkflowRuns: async () => [],
      listIssueComments: async () => null,
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async () => null,
      getBranchProtection: async () => null,
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => null,
    }

    try {
      const result = await syncUpstreamState("test/repo", "/tmp", { store, client })
      // Open #1 is unchanged so skipped; the important assertion is removal
      expect(result.issues.upserted + result.issues.skipped).toBeGreaterThanOrEqual(1)
      expect(result.issues.removed).toBeGreaterThanOrEqual(1)
      expect(result.pullRequests.upserted + result.pullRequests.skipped).toBeGreaterThanOrEqual(1)
      expect(result.pullRequests.removed).toBeGreaterThanOrEqual(1)
      // Stale #2 and #20 should be gone
      expect(store.getIssue("test/repo", 2)).toBeNull()
      expect(store.getPullRequest("test/repo", 20)).toBeNull()
      // Open #1 and #10 should remain
      expect(store.getIssue("test/repo", 1)).not.toBeNull()
      expect(store.getPullRequest("test/repo", 10)).not.toBeNull()
    } finally {
      store.close()
    }
  })

  test("CI runs are upserted into store", async () => {
    const store = createStore()
    const client: GitHubClient = {
      listIssues: async () => [],
      listPullRequests: async () => [],
      listWorkflowRuns: async () => [
        {
          headSha: "abc123",
          databaseId: 999,
          status: "completed",
          conclusion: "success",
          url: "https://example.com/run/999",
        },
        {
          headSha: "def456",
          databaseId: 888,
          status: "in_progress",
          conclusion: "",
          url: "https://example.com/run/888",
        },
      ],
      listIssueComments: async () => null,
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async () => null,
      getBranchProtection: async () => null,
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => null,
    }

    try {
      const result = await syncUpstreamState("test/repo", "/tmp", { store, client })
      expect(result.ciStatuses.upserted).toBe(2)
      const ci = store.getCiStatus<{ run_id: number; conclusion: string }>("test/repo", "abc123")
      expect(ci?.run_id).toBe(999)
      expect(ci?.conclusion).toBe("success")
      const ci2 = store.getCiStatus<{ run_id: number; conclusion: string }>("test/repo", "def456")
      expect(ci2?.run_id).toBe(888)
      expect(ci2?.conclusion).toBe("")
    } finally {
      store.close()
    }
  })

  test("empty open lists remove all stale rows", async () => {
    const store = createStore()
    store.upsertIssues("test/repo", [
      { number: 1, title: "Stale" },
      { number: 2, title: "Also stale" },
    ])

    const client: GitHubClient = {
      listIssues: async (_cwd, state) => (state === "open" ? [] : []),
      listPullRequests: async (_cwd, state) => (state === "open" ? [] : []),
      listWorkflowRuns: async () => [],
      listIssueComments: async () => null,
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async () => null,
      getBranchProtection: async () => null,
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => null,
    }

    try {
      const result = await syncUpstreamState("test/repo", "/tmp", { store, client })
      // 0 open issues upserted, but stale rows should be purged
      expect(result.issues.upserted).toBe(0)
      expect(result.issues.removed).toBe(2)
      expect(store.getIssue("test/repo", 1)).toBeNull()
      expect(store.getIssue("test/repo", 2)).toBeNull()
    } finally {
      store.close()
    }
  })
})

describe("IssueStore label operations", () => {
  test("upserts and lists labels within TTL", () => {
    const store = createStore()
    try {
      store.upsertLabels("owner/repo", [
        { name: "bug", color: "d73a4a", description: "Something broken" },
        { name: "enhancement", color: "a2eeef", description: "New feature" },
      ])
      const labels = store.listLabels<{ name: string }>("owner/repo")
      expect(labels).toHaveLength(2)
      expect(labels.map((l) => l.name).sort()).toEqual(["bug", "enhancement"])
    } finally {
      store.close()
    }
  })

  test("removeStaleLabels purges labels not in current set", () => {
    const store = createStore()
    try {
      store.upsertLabels("owner/repo", [
        { name: "bug", color: "d73a4a" },
        { name: "wontfix", color: "ffffff" },
        { name: "enhancement", color: "a2eeef" },
      ])
      const removed = store.removeStaleLabels("owner/repo", new Set(["bug", "enhancement"]))
      expect(removed).toBe(1)
      const labels = store.listLabels<{ name: string }>("owner/repo")
      expect(labels.map((l) => l.name).sort()).toEqual(["bug", "enhancement"])
    } finally {
      store.close()
    }
  })
})

describe("IssueStore milestone operations", () => {
  test("upserts and lists milestones within TTL", () => {
    const store = createStore()
    try {
      store.upsertMilestones("owner/repo", [
        { number: 1, title: "v1.0" },
        { number: 2, title: "v2.0" },
      ])
      const milestones = store.listMilestones<{ title: string }>("owner/repo")
      expect(milestones).toHaveLength(2)
      expect(milestones.map((m) => m.title).sort()).toEqual(["v1.0", "v2.0"])
    } finally {
      store.close()
    }
  })

  test("removeStaleMilestones purges milestones not in current set", () => {
    const store = createStore()
    try {
      store.upsertMilestones("owner/repo", [
        { number: 1, title: "v1.0" },
        { number: 2, title: "v2.0" },
      ])
      const removed = store.removeStaleMilestones("owner/repo", new Set([1]))
      expect(removed).toBe(1)
      const milestones = store.listMilestones<{ title: string }>("owner/repo")
      expect(milestones).toHaveLength(1)
      expect(milestones[0]!.title).toBe("v1.0")
    } finally {
      store.close()
    }
  })
})

describe("syncUpstreamState with labels, milestones, and branch data", () => {
  test("syncs labels and milestones into store", async () => {
    const store = createStore()
    const client: GitHubClient = {
      listIssues: async () => [],
      listPullRequests: async () => [],
      listWorkflowRuns: async () => [],
      listIssueComments: async () => null,
      listLabels: async () => [
        { name: "bug", color: "d73a4a", description: "Something broken" },
        { name: "feature", color: "a2eeef" },
      ],
      listMilestones: async () => [{ number: 1, title: "v1.0", state: "open" }],
      listBranchWorkflowRuns: async () => null,
      getBranchProtection: async () => null,
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => null,
    }

    try {
      const result = await syncUpstreamState("test/repo", "/tmp", { store, client })
      expect(result.labels.upserted).toBe(2)
      expect(result.milestones.upserted).toBe(1)
      const labels = store.listLabels<{ name: string }>("test/repo")
      expect(labels).toHaveLength(2)
      const milestones = store.listMilestones<{ title: string }>("test/repo")
      expect(milestones).toHaveLength(1)
      expect(milestones[0]!.title).toBe("v1.0")
    } finally {
      store.close()
    }
  })

  test("syncs branch CI runs for open PR branches", async () => {
    const store = createStore()
    const client: GitHubClient = {
      listIssues: async () => [],
      listPullRequests: async (_cwd, state) => {
        if (state === "open") return [{ number: 1, title: "PR", headRefName: "feat/x" }]
        return []
      },
      listWorkflowRuns: async () => [],
      listIssueComments: async () => null,
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async (_cwd, branch) => {
        if (branch === "main" || branch === "feat/x") {
          return [
            {
              headSha: "abc",
              databaseId: 100,
              status: "completed",
              conclusion: "success",
              url: "u",
            },
          ]
        }
        return null
      },
      getBranchProtection: async () => null,
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => null,
    }

    try {
      const result = await syncUpstreamState("test/repo", "/tmp", { store, client })
      // main + feat/x = 2 branches, 1 run each
      expect(result.branchCi.upserted).toBe(2)
      const mainRuns = store.getCiBranchRuns<{ databaseId: number }>("test/repo", "main")
      expect(mainRuns).toHaveLength(1)
      const featRuns = store.getCiBranchRuns<{ databaseId: number }>("test/repo", "feat/x")
      expect(featRuns).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  test("enforces bounded concurrency cap of at most 4 across all raw enrichment requests", async () => {
    const store = createStore()
    let inFlight = 0
    let maxInFlight = 0
    const delay = () =>
      new Promise((resolve) => {
        inFlight++
        if (inFlight > maxInFlight) maxInFlight = inFlight
        setTimeout(() => {
          inFlight--
          resolve(null)
        }, 20)
      })

    const client: GitHubClient = {
      listIssues: async () => [],
      listPullRequests: async (_cwd, state) => {
        if (state === "open") {
          return [
            { number: 1, title: "PR 1", headRefName: "feat/1" },
            { number: 2, title: "PR 2", headRefName: "feat/2" },
            { number: 3, title: "PR 3", headRefName: "feat/3" },
            { number: 4, title: "PR 4", headRefName: "feat/4" },
            { number: 5, title: "PR 5", headRefName: "feat/5" },
          ]
        }
        return []
      },
      listWorkflowRuns: async () => [],
      listIssueComments: async () => {
        await delay()
        return [{ id: 1 }]
      },
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async () => {
        await delay()
        return []
      },
      getBranchProtection: async () => {
        await delay()
        return null
      },
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => {
        await delay()
        return []
      },
    }

    try {
      const result = await syncUpstreamState("test/repo", "/tmp", { store, client })
      expect(result.prBranchDetail.upserted).toBe(5)
      expect(maxInFlight).toBeLessThanOrEqual(4)
      expect(maxInFlight).toBeGreaterThan(0)
    } finally {
      store.close()
    }
  })

  test("enriches only changed PRs and their head branches during refresh", async () => {
    const store = createStore()
    const branchRunCalls: string[] = []
    const branchProtectionCalls: string[] = []
    const commentCalls: number[] = []
    const reviewCalls: number[] = []

    let prs: Array<{
      number: number
      title: string
      headRefName: string
      requestedReviewers?: Array<{ login: string }>
    }> = [
      { number: 11, title: "PR 11", headRefName: "feat/three" },
      { number: 22, title: "PR 22", headRefName: "feat/two" },
      { number: 33, title: "PR 33", headRefName: "feat/one" },
    ]

    const client: GitHubClient = {
      listIssues: async () => [],
      listPullRequests: async (_cwd, state) => (state === "open" ? prs : []),
      listWorkflowRuns: async () => [],
      listIssueComments: async (_cwd, issueNumber) => {
        commentCalls.push(issueNumber)
        return [{ id: 1 }]
      },
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async (_cwd, branch) => {
        branchRunCalls.push(branch)
        return []
      },
      getBranchProtection: async (_cwd, branch) => {
        branchProtectionCalls.push(branch)
        return null
      },
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async (_cwd, prNumber) => {
        reviewCalls.push(prNumber)
        return []
      },
    }

    try {
      // First sync: all 3 PRs are new
      const firstResult = await syncUpstreamState("test/repo", "/tmp", { store, client })
      expect(firstResult.prBranchDetail.upserted).toBe(3)
      expect(commentCalls).toEqual([11, 22, 33])
      expect(reviewCalls).toEqual([11, 22, 33])
      expect(branchRunCalls).toContain("main")
      expect(branchRunCalls).toContain("feat/three")
      expect(branchRunCalls).toContain("feat/two")
      expect(branchRunCalls).toContain("feat/one")

      // Clear call trackers
      branchRunCalls.length = 0
      branchProtectionCalls.length = 0
      commentCalls.length = 0
      reviewCalls.length = 0

      // Second sync: modify only PR 22
      prs = [
        { number: 11, title: "PR 11", headRefName: "feat/three" },
        {
          number: 22,
          title: "PR 22 updated",
          headRefName: "feat/two",
          requestedReviewers: [{ login: "alice" }],
        },
        { number: 33, title: "PR 33", headRefName: "feat/one" },
      ]

      const secondResult = await syncUpstreamState("test/repo", "/tmp", { store, client })
      expect(secondResult.prBranchDetail.upserted).toBe(1)
      expect(secondResult.prBranchDetail.changes.map((c) => c.key)).toEqual(["feat/two"])

      // Only PR 22 and its head branch (+ default branch) were requested
      expect(commentCalls).toEqual([22])
      expect(reviewCalls).toEqual([22])
      expect(branchRunCalls).toEqual(["main", "feat/two"])
      expect(branchProtectionCalls).toEqual(["main", "feat/two"])
    } finally {
      store.close()
    }
  })

  test("refreshes default branch CI runs and protection when no PRs changed", async () => {
    const store = createStore()
    const branchRunCalls: string[] = []
    const branchProtectionCalls: string[] = []
    const prCommentCalls: number[] = []
    const reviewCalls: number[] = []

    const prs = [{ number: 11, title: "PR 11", headRefName: "feat/three" }]

    let issues = [{ number: 1, title: "Issue 1", updatedAt: "2024-01-01T00:00:00Z" }]

    const client: GitHubClient = {
      listIssues: async () => issues,
      listPullRequests: async (_cwd, state) => (state === "open" ? prs : []),
      listWorkflowRuns: async () => [],
      listIssueComments: async (_cwd, issueNumber) => {
        if (prs.some((p) => p.number === issueNumber)) {
          prCommentCalls.push(issueNumber)
        }
        return []
      },
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async (_cwd, branch) => {
        branchRunCalls.push(branch)
        return []
      },
      getBranchProtection: async (_cwd, branch) => {
        branchProtectionCalls.push(branch)
        return null
      },
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async (_cwd, prNumber) => {
        reviewCalls.push(prNumber)
        return []
      },
    }

    try {
      await syncUpstreamState("test/repo", "/tmp", { store, client })

      branchRunCalls.length = 0
      branchProtectionCalls.length = 0
      prCommentCalls.length = 0
      reviewCalls.length = 0

      // Update issues to trigger sync, keeping PRs unchanged
      issues = [{ number: 1, title: "Issue 1 updated", updatedAt: "2024-01-02T00:00:00Z" }]

      await syncUpstreamState("test/repo", "/tmp", { store, client })

      // Default branch should be synced, but not unchanged PR branch
      expect(branchRunCalls).toEqual(["main"])
      expect(branchProtectionCalls).toEqual(["main"])
      expect(prCommentCalls).toEqual([])
      expect(reviewCalls).toEqual([])
    } finally {
      store.close()
    }
  })

  test("unchanged issues and PRs stay inside the read TTL after a resync", async () => {
    const store = createStore()
    const issues = [{ number: 1, title: "Issue 1", updatedAt: "2024-01-01T00:00:00Z" }]
    const prs = [{ number: 11, title: "PR 11", headRefName: "feat/a" }]
    const client: GitHubClient = {
      listIssues: async (_cwd, state) => (state === "open" ? issues : []),
      listPullRequests: async (_cwd, state) => (state === "open" ? prs : []),
      listWorkflowRuns: async () => [],
      listIssueComments: async () => [],
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async () => [],
      getBranchProtection: async () => null,
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => [],
    }
    const hourMs = 60 * 60 * 1000
    const start = Date.now()

    try {
      await syncUpstreamState("test/repo", "/tmp", { store, client })
      setSystemTime(new Date(start + 2 * hourMs))
      // Control: without a resync the rows have aged out of a 1h window.
      expect(store.listIssues("test/repo", hourMs)).toHaveLength(0)

      const result = await syncUpstreamState("test/repo", "/tmp", { store, client })
      expect(result.issues.skipped).toBe(1)
      expect(result.issues.upserted).toBe(0)
      expect(store.listIssues("test/repo", hourMs)).toHaveLength(1)
      expect(store.listPullRequests("test/repo", hourMs)).toHaveLength(1)
    } finally {
      setSystemTime()
      store.close()
    }
  })

  test("applies results in deterministic branch and PR order regardless of fetch completion order", async () => {
    const store = createStore()

    const prs = [
      { number: 11, title: "PR 11", headRefName: "feat/three" },
      { number: 22, title: "PR 22", headRefName: "feat/two" },
      { number: 33, title: "PR 33", headRefName: "feat/one" },
    ]

    // Complete in reverse order (PR 33 finishes first, PR 11 finishes last)
    const client: GitHubClient = {
      listIssues: async () => [],
      listPullRequests: async (_cwd, state) => (state === "open" ? prs : []),
      listWorkflowRuns: async () => [],
      listIssueComments: async (_cwd, num) => {
        const delay = num === 11 ? 50 : num === 22 ? 25 : 5
        await new Promise((r) => setTimeout(r, delay))
        return [{ id: num }]
      },
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async (_cwd, branch) => {
        const delay = branch === "main" ? 40 : 10
        await new Promise((r) => setTimeout(r, delay))
        return [
          {
            headSha: `sha-${branch}`,
            databaseId: 100,
            status: "completed",
            conclusion: "success",
            url: `url-${branch}`,
          },
        ]
      },
      getBranchProtection: async () => null,
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async (_cwd, num) => {
        const delay = num === 11 ? 45 : num === 22 ? 20 : 5
        await new Promise((r) => setTimeout(r, delay))
        return []
      },
    }

    try {
      const result = await syncUpstreamState("test/repo", "/tmp", { store, client })
      expect(result.prBranchDetail.upserted).toBe(3)
      expect(result.prBranchDetail.changes.map((c) => c.key)).toEqual([
        "feat/three",
        "feat/two",
        "feat/one",
      ])
      expect(result.branchCi.changes.map((c) => c.key)).toEqual([
        "main",
        "feat/three",
        "feat/two",
        "feat/one",
      ])
    } finally {
      store.close()
    }
  })

  test("preserves existing cached details when enrichment returns null (fail-open)", async () => {
    const store = createStore()
    const prs = [{ number: 11, title: "PR 11", headRefName: "feat/three" }]

    const client1: GitHubClient = {
      listIssues: async () => [],
      listPullRequests: async (_cwd, state) => (state === "open" ? prs : []),
      listWorkflowRuns: async () => [],
      listIssueComments: async () => [{ id: 101, body: "hello" }],
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async () => [
        { headSha: "sha1", databaseId: 1, status: "completed", conclusion: "success", url: "u" },
      ],
      getBranchProtection: async () => ({
        branch: "main",
        enforceAdmins: true,
        requiredLinearHistory: false,
        allowForcePushes: false,
        allowDeletions: false,
      }),
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => [],
    }

    try {
      await syncUpstreamState("test/repo", "/tmp", { store, client: client1 })
      const initialRuns = store.getCiBranchRuns("test/repo", "main")
      expect(initialRuns).toHaveLength(1)
      const initialDetail = store.getPrBranchDetail("test/repo", "feat/three")
      expect(initialDetail).not.toBeNull()
      expect(initialDetail!.commentCount).toBe(1)

      // Second client returns null for branch runs and branch protection
      const client2: GitHubClient = {
        listIssues: async () => [],
        listPullRequests: async (_cwd, state) =>
          state === "open"
            ? [{ number: 11, title: "PR 11 modified", headRefName: "feat/three" }]
            : [],
        listWorkflowRuns: async () => [],
        listIssueComments: async () => null,
        listLabels: async () => [],
        listMilestones: async () => [],
        listBranchWorkflowRuns: async () => null,
        getBranchProtection: async () => null,
        listIssueEventsSince: async () => null,
        listPullRequestReviews: async () => null,
      }

      await syncUpstreamState("test/repo", "/tmp", { store, client: client2 })
      // Previously cached runs and protection remain
      const preservedRuns = store.getCiBranchRuns("test/repo", "main")
      expect(preservedRuns).toHaveLength(1)
      const preservedProtection = store.getBranchProtection("test/repo", "main")
      expect(preservedProtection).not.toBeNull()
    } finally {
      store.close()
    }
  })

  test("null labels/milestones are handled gracefully", async () => {
    const store = createStore()
    const client: GitHubClient = {
      listIssues: async () => null,
      listPullRequests: async () => null,
      listWorkflowRuns: async () => null,
      listIssueComments: async () => null,
      listLabels: async () => null,
      listMilestones: async () => null,
      listBranchWorkflowRuns: async () => null,
      getBranchProtection: async () => null,
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => null,
    }

    try {
      const result = await syncUpstreamState("test/repo", "/tmp", { store, client })
      expect(result.labels.upserted).toBe(0)
      expect(result.milestones.upserted).toBe(0)
      expect(result.branchCi.upserted).toBe(0)
      expect(result.prBranchDetail.upserted).toBe(0)
      expect(result.branchProtection.upserted).toBe(0)
    } finally {
      store.close()
    }
  })
})

describe("IssueStore branch protection operations", () => {
  test("upserts and retrieves branch protection within TTL", () => {
    const store = createStore()
    try {
      const rules = {
        branch: "main",
        enforceAdmins: true,
        requiredLinearHistory: false,
        allowForcePushes: false,
        allowDeletions: false,
        requiredReviews: {
          requiredApprovingReviewCount: 2,
          dismissStaleReviews: true,
          requireCodeOwnerReviews: true,
        },
        requiredStatusChecks: {
          strict: true,
          contexts: ["ci/build", "ci/test"],
        },
      }
      store.upsertBranchProtection("owner/repo", "main", rules)
      const cached = store.getBranchProtection<typeof rules>("owner/repo", "main")
      expect(cached).not.toBeNull()
      expect(cached!.enforceAdmins).toBe(true)
      expect(cached!.requiredReviews?.requiredApprovingReviewCount).toBe(2)
      expect(cached!.requiredStatusChecks?.contexts).toEqual(["ci/build", "ci/test"])
    } finally {
      store.close()
    }
  })

  test("returns null for unknown branch", () => {
    const store = createStore()
    try {
      const result = store.getBranchProtection("owner/repo", "nonexistent")
      expect(result).toBeNull()
    } finally {
      store.close()
    }
  })

  test("removeBranchProtection clears cached entry", () => {
    const store = createStore()
    try {
      store.upsertBranchProtection("owner/repo", "main", { branch: "main", enforceAdmins: false })
      expect(store.getBranchProtection("owner/repo", "main")).not.toBeNull()
      store.removeBranchProtection("owner/repo", "main")
      expect(store.getBranchProtection("owner/repo", "main")).toBeNull()
    } finally {
      store.close()
    }
  })

  test("clearCachedData removes branch protection", () => {
    const store = createStore()
    try {
      store.upsertBranchProtection("owner/repo", "main", { branch: "main", enforceAdmins: true })
      store.clearCachedData("owner/repo")
      expect(store.getBranchProtection("owner/repo", "main")).toBeNull()
    } finally {
      store.close()
    }
  })
})

describe("syncUpstreamState with branch protection", () => {
  test("syncs branch protection rules for default branch", async () => {
    const store = createStore()
    const client: GitHubClient = {
      listIssues: async () => [],
      listPullRequests: async () => [],
      listWorkflowRuns: async () => [],
      listIssueComments: async () => null,
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async () => null,
      getBranchProtection: async (_cwd, branch) => {
        if (branch === "main") {
          return {
            branch: "main",
            enforceAdmins: true,
            requiredLinearHistory: true,
            allowForcePushes: false,
            allowDeletions: false,
            requiredStatusChecks: { strict: true, contexts: ["ci"] },
          }
        }
        return null
      },
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => null,
    }

    try {
      const result = await syncUpstreamState("test/repo", "/tmp", { store, client })
      expect(result.branchProtection.upserted).toBe(1)
      const cached = store.getBranchProtection<{ enforceAdmins: boolean }>("test/repo", "main")
      expect(cached).not.toBeNull()
      expect(cached!.enforceAdmins).toBe(true)
    } finally {
      store.close()
    }
  })

  test("null branch protection is handled gracefully", async () => {
    const store = createStore()
    const client: GitHubClient = {
      listIssues: async () => [],
      listPullRequests: async () => [],
      listWorkflowRuns: async () => [],
      listIssueComments: async () => null,
      listLabels: async () => [],
      listMilestones: async () => [],
      listBranchWorkflowRuns: async () => null,
      getBranchProtection: async () => null,
      listIssueEventsSince: async () => null,
      listPullRequestReviews: async () => null,
    }

    try {
      const result = await syncUpstreamState("test/repo", "/tmp", { store, client })
      expect(result.branchProtection.upserted).toBe(0)
    } finally {
      store.close()
    }
  })
})

describe("IssueStoreReader", () => {
  test("IssueStore.asReader() returns a valid IssueStoreReader", async () => {
    const store = createStore()
    try {
      store.upsertIssues("test/repo", [
        { number: 1, title: "Issue A" },
        { number: 2, title: "Issue B" },
      ])
      store.upsertPullRequests("test/repo", [{ number: 10, title: "PR X" }])

      const reader: IssueStoreReader = store.asReader()
      const issues = await reader.listIssues<{ title: string }>("test/repo")
      expect(issues).toHaveLength(2)
      expect(issues[0]!.title).toBe("Issue A")

      const prs = await reader.listPullRequests<{ title: string }>("test/repo")
      expect(prs).toHaveLength(1)
      expect(prs[0]!.title).toBe("PR X")

      const issue = await reader.getIssue<{ title: string }>("test/repo", 1)
      expect(issue?.title).toBe("Issue A")

      store.upsertPullRequests("test/repo", [{ number: 10, title: "PR X", headRefName: "feat/x" }])
      store.upsertCiStatuses("test/repo", [
        { sha: "deadbeef", run_id: 99, status: "completed", conclusion: "success", url: "u" },
      ])
      store.upsertCiBranchRuns("test/repo", "main", [
        { databaseId: 1, status: "completed", conclusion: "success", workflowName: "CI" },
      ])
      store.upsertPrBranchDetail("test/repo", "feat/x", {
        reviewDecision: "REVIEW_REQUIRED",
        requestedReviewers: [],
        commentCount: 2,
        changesRequestedReviews: [],
        mergeable: "UNKNOWN",
      })

      const pr = await reader.getPullRequest<{ title: string }>("test/repo", 10)
      expect(pr?.title).toBe("PR X")

      const ci = await reader.getCiStatus<{ conclusion: string }>("test/repo", "deadbeef")
      expect(ci?.conclusion).toBe("success")

      const runs = await reader.getCiBranchRuns<{ workflowName: string }>("test/repo", "main")
      expect(runs).toHaveLength(1)
      expect(runs![0]!.workflowName).toBe("CI")

      const detail = await reader.getPrBranchDetail("test/repo", "feat/x")
      expect(detail?.commentCount).toBe(2)

      store.upsertLabels("test/repo", [{ name: "bug", color: "d73a4a" }])
      store.upsertMilestones("test/repo", [{ number: 1, title: "v1.0" }])
      const labels = await reader.listLabels<{ name: string }>("test/repo")
      expect(labels).toHaveLength(1)
      expect(labels[0]!.name).toBe("bug")
      const milestones = await reader.listMilestones<{ title: string }>("test/repo")
      expect(milestones).toHaveLength(1)
      expect(milestones[0]!.title).toBe("v1.0")

      store.upsertBranchProtection("test/repo", "main", { branch: "main", enforceAdmins: true })
      const protection = await reader.getBranchProtection<{ enforceAdmins: boolean }>(
        "test/repo",
        "main"
      )
      expect(protection).not.toBeNull()
      expect(protection!.enforceAdmins).toBe(true)

      const missing = await reader.getIssue("test/repo", 999)
      expect(missing).toBeNull()
    } finally {
      store.close()
    }
  })

  test("mock IssueStoreReader can substitute for real stores", async () => {
    const data = [{ number: 42, title: "Mocked" }]
    const mockReader: IssueStoreReader = {
      listIssues: async <T = unknown>() => data as T[],
      listPullRequests: async <T = unknown>() => [] as T[],
      getIssue: async <T = unknown>(_repo: string, num: number) =>
        (num === 42 ? data[0] : null) as T | null,
      getPullRequest: async () => null,
      getCiStatus: async () => null,
      getCiBranchRuns: async () => null,
      getPrBranchDetail: async () => null,
      listIssueComments: async () => null,
      getLatestCommentAt: async () => null,
      listLabels: async <T = unknown>() => [] as T[],
      listMilestones: async <T = unknown>() => [] as T[],
      getBranchProtection: async () => null,
      listSessionEdits: async <T = unknown>() => [] as T[],
    }

    const issues = await mockReader.listIssues("any/repo")
    expect(issues).toHaveLength(1)
    expect(issues[0]).toEqual({ number: 42, title: "Mocked" })

    const found = await mockReader.getIssue("any/repo", 42)
    expect(found).toEqual({ number: 42, title: "Mocked" })

    const notFound = await mockReader.getIssue("any/repo", 99)
    expect(notFound).toBeNull()
  })

  test("asReader() returns empty arrays for repos with no data", async () => {
    const store = createStore()
    try {
      const reader = store.asReader()
      const issues = await reader.listIssues("nonexistent/repo")
      expect(issues).toEqual([])
      const prs = await reader.listPullRequests("nonexistent/repo")
      expect(prs).toEqual([])
      const issue = await reader.getIssue("nonexistent/repo", 1)
      expect(issue).toBeNull()
    } finally {
      store.close()
    }
  })

  test("asReader() returns empty after TTL expiry", async () => {
    const store = createStore()
    try {
      store.upsertIssues("test/repo", [{ number: 1, title: "Old" }])
      // Default TTL is 5 minutes; passing ttlMs=0 to listIssues forces expiry
      // asReader() uses default TTL, but we can verify the sync read returns empty with 0 TTL
      const expired = store.listIssues("test/repo", 0)
      expect(expired).toEqual([])
      // asReader() uses default TTL — data just inserted should still be fresh
      const reader = store.asReader()
      const fresh = await reader.listIssues("test/repo")
      expect(fresh).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  test("asReader() reflects mutations between calls", async () => {
    const store = createStore()
    try {
      const reader = store.asReader()
      // Initially empty
      expect(await reader.listIssues("test/repo")).toEqual([])
      // Add data after reader creation
      store.upsertIssues("test/repo", [{ number: 5, title: "New" }])
      // Reader should reflect the new data
      const issues = await reader.listIssues<{ title: string }>("test/repo")
      expect(issues).toHaveLength(1)
      expect(issues[0]!.title).toBe("New")
    } finally {
      store.close()
    }
  })

  test("createNoOpStore returns empty IssueStoreReader via asReader()", async () => {
    resetIssueStore()

    // Bun SQLite cannot open a directory as a database file; this forces
    // getIssueStore() to fall back to createNoOpStore().
    const dbPath = join(
      tmpdir(),
      `swiz-noop-dbdir-${Date.now()}-${Math.random().toString(36).slice(2)}`
    )
    mkdirSync(dbPath, { recursive: true })

    const store = getIssueStore(dbPath)
    const reader = store.asReader()

    expect(await reader.listIssues("owner/repo")).toEqual([])
    expect(await reader.listPullRequests("owner/repo")).toEqual([])
    expect(await reader.getIssue("owner/repo", 1)).toBeNull()
    expect(await reader.getPullRequest("owner/repo", 1)).toBeNull()
    expect(await reader.getCiStatus("owner/repo", "sha")).toBeNull()
    expect(await reader.getCiBranchRuns("owner/repo", "main")).toBeNull()
    expect(await reader.getPrBranchDetail("owner/repo", "feat/a")).toBeNull()
  })
})

describe("DaemonBackedIssueStore", () => {
  afterEach(() => {
    resetDaemonBackedStore()
  })

  test("getPullRequest maps gh-query JSON array to a single object", async () => {
    const fetchMock = (async () =>
      Response.json({ value: [{ number: 9, title: "T" }], hit: false })) as unknown as typeof fetch
    const store = new DaemonBackedIssueStore(fetchMock)
    const pr = await store.getPullRequest<{ number: number; title: string }>("owner/repo", 9)
    expect(pr).toEqual({ number: 9, title: "T" })
  })

  test("getCiStatus maps first workflow run to upsertCiStatuses-compatible shape", async () => {
    const fetchMock = (async () =>
      Response.json({
        value: [
          {
            databaseId: 42,
            status: "completed",
            conclusion: "success",
            url: "https://example.com/run",
            headSha: "abc123",
          },
        ],
        hit: false,
      })) as unknown as typeof fetch
    const store = new DaemonBackedIssueStore(fetchMock)
    const st = await store.getCiStatus("owner/repo", "abc123")
    expect(st).toMatchObject({
      sha: "abc123",
      run_id: 42,
      status: "completed",
      conclusion: "success",
      url: "https://example.com/run",
    })
  })

  test("getCiBranchRuns returns workflow rows from gh-query", async () => {
    const rows = [{ databaseId: 1, workflowName: "CI" }]
    const fetchMock = (async () =>
      Response.json({ value: rows, hit: false })) as unknown as typeof fetch
    const store = new DaemonBackedIssueStore(fetchMock)
    const runs = await store.getCiBranchRuns("owner/repo", "main")
    expect(runs).toEqual(rows)
  })

  test("getPrBranchDetail maps reviewDecision and comment count", async () => {
    const fetchMock = (async () =>
      Response.json({
        value: [
          {
            reviewDecision: "APPROVED",
            comments: [{ id: 1 }, { id: 2 }],
            requestedReviewers: [{ login: "alice" }],
            reviews: [{ state: "APPROVED", author: { login: "bob" }, body: "lgtm" }],
            mergeable: "MERGEABLE",
          },
        ],
        hit: false,
      })) as unknown as typeof fetch
    const store = new DaemonBackedIssueStore(fetchMock)
    const d = await store.getPrBranchDetail("owner/repo", "feature/foo")
    expect(d).toEqual({
      reviewDecision: "APPROVED",
      requestedReviewers: ["alice"],
      commentCount: 2,
      changesRequestedReviews: [],
      mergeable: "MERGEABLE",
    })
  })

  test("returns null from read helpers when gh-query value is null", async () => {
    const fetchMock = (async () =>
      Response.json({ value: null, hit: false })) as unknown as typeof fetch
    const store = new DaemonBackedIssueStore(fetchMock)
    expect(await store.getPullRequest("owner/repo", 1)).toBeNull()
    expect(await store.getCiStatus("owner/repo", "sha")).toBeNull()
    expect(await store.getCiBranchRuns("owner/repo", "main")).toBeNull()
    expect(await store.getPrBranchDetail("owner/repo", "b")).toBeNull()
  })

  test("listSessionEdits fetches from session-edits/list daemon endpoint", async () => {
    const fetchMock = (async (url: any, init: any) => {
      const body = JSON.parse(init?.body as string)
      expect(url).toContain("/session-edits/list")
      expect(body.projectKey).toBe("project-1")
      expect(body.sessionId).toBe("session-2")
      return Response.json({ edits: [{ file_path: "src/file.ts", updated_at: 12345 }] })
    }) as unknown as typeof fetch
    const store = new DaemonBackedIssueStore(fetchMock)
    const result = await store.listSessionEdits("project-1", "session-2")
    expect(result).toEqual([{ file_path: "src/file.ts", updated_at: 12345 }])
  })
})

describe("tryRestFallback", () => {
  test("returns null and does not throw for unrecognised commands", async () => {
    const result = await tryRestFallback(["status", "check"], "/tmp")
    expect(result).toBeNull()
  })

  test("returns null for empty args (no mapping)", async () => {
    const result = await tryRestFallback([], "/tmp")
    expect(result).toBeNull()
  })

  test("returns null for commit list (no REST mapping)", async () => {
    const result = await tryRestFallback(["commit", "list"], "/tmp")
    expect(result).toBeNull()
  })
})

describe("Store migration", () => {
  test("adds pull_requests and ci_status tables to an existing v1 database", () => {
    const dir = join(
      tmpdir(),
      `swiz-issue-store-migrate-${Date.now()}-${Math.random().toString(36).slice(2)}`
    )
    mkdirSync(dir, { recursive: true })
    const dbPath = join(dir, "migrate.db")

    // Create a v1 database with only issues + pending_mutations
    const rawDb = new Database(dbPath)
    rawDb.run("PRAGMA journal_mode=WAL")
    rawDb.run(`
      CREATE TABLE IF NOT EXISTS issues (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        data TEXT NOT NULL,
        synced_at INTEGER NOT NULL,
        PRIMARY KEY (repo, number)
      )
    `)
    rawDb.run(`
      CREATE TABLE IF NOT EXISTS pending_mutations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo TEXT NOT NULL,
        mutation TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_attempt INTEGER,
        attempts INTEGER DEFAULT 0
      )
    `)
    // Insert a pre-existing issue
    rawDb.run("INSERT INTO issues (repo, number, data, synced_at) VALUES (?, ?, ?, ?)", [
      "owner/repo",
      1,
      JSON.stringify({ number: 1, title: "Existing" }),
      Date.now(),
    ])
    rawDb.close()

    // Open with IssueStore — migration should add new tables without destroying old data
    const store = new IssueStore(dbPath)
    try {
      // Existing issue data survives migration
      const issue = store.getIssue<{ title: string }>("owner/repo", 1)
      expect(issue).not.toBeNull()
      expect(issue!.title).toBe("Existing")

      // New PR table works
      store.upsertPullRequests("owner/repo", [{ number: 5, title: "New PR" }])
      const pr = store.getPullRequest<{ title: string }>("owner/repo", 5)
      expect(pr!.title).toBe("New PR")

      // New CI status table works
      store.upsertCiStatuses("owner/repo", [{ sha: "abc", status: "completed" }])
      const ci = store.getCiStatus<{ status: string }>("owner/repo", "abc")
      expect(ci!.status).toBe("completed")
    } finally {
      store.close()
    }
  })
})

describe("IssueStore retention", () => {
  const event = (id: number) => ({
    id,
    event: "labeled",
    created_at: new Date(Date.UTC(2026, 0, 1) + id * 1000).toISOString(),
    actor: { login: "alice" },
    issue: { number: 1 },
  })

  test("maintain caps the event log per repo and overall, keeping the newest", () => {
    const store = createStore()
    try {
      const { issueEventsPerRepo, issueEventsTotal } = ISSUE_STORE_RETENTION
      const repos = Math.ceil(issueEventsTotal / issueEventsPerRepo) + 2
      for (let repo = 0; repo < repos; repo++) {
        store.appendIssueEvents(
          `owner/repo-${repo}`,
          Array.from({ length: issueEventsPerRepo + 5 }, (_, i) => event(repo * 10_000 + i))
        )
      }

      // Control: nothing is trimmed until maintain runs.
      expect(store.listIssueEvents("owner/repo-0", { limit: 10_000 })).toHaveLength(
        issueEventsPerRepo + 5
      )

      const result = store.maintain()
      expect(result.deletedRows).toBeGreaterThan(0)

      const newestRepo = store.listIssueEvents<{ id: number }>(`owner/repo-${repos - 1}`, {
        limit: 10_000,
      })
      expect(newestRepo).toHaveLength(issueEventsPerRepo)
      expect(newestRepo[0]?.payload.id).toBe((repos - 1) * 10_000 + issueEventsPerRepo + 4)

      let total = 0
      for (let repo = 0; repo < repos; repo++) {
        total += store.listIssueEvents(`owner/repo-${repo}`, { limit: 10_000 }).length
      }
      expect(total).toBe(issueEventsTotal)
      // The overall cap drops the oldest repos first.
      expect(store.listIssueEvents("owner/repo-0", { limit: 10_000 })).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  test("maintain expires stale cache and session rows but keeps recent ones", () => {
    const store = createStore()
    try {
      const now = Date.now()
      const old = now - ISSUE_STORE_RETENTION.staleRowMaxAgeMs - 1000
      store.recordSessionEdit("proj", "old-session", "/a.ts", old)
      store.recordSessionEdit("proj", "new-session", "/a.ts", now)
      store.setHttpCache("owner/repo", "/fresh", "etag", "{}")

      store.maintain(now)
      expect(store.listSessionEdits("proj", "old-session")).toHaveLength(0)
      expect(store.listSessionEdits("proj", "new-session")).toHaveLength(1)
      expect(store.getHttpCache("owner/repo", "/fresh")).not.toBeNull()

      store.maintain(now + ISSUE_STORE_RETENTION.httpCacheMaxAgeMs + 1000)
      expect(store.getHttpCache("owner/repo", "/fresh")).toBeNull()
    } finally {
      store.close()
    }
  })

  test("maintain shrinks the file once enough space is free", () => {
    const store = createStore()
    try {
      const body = "x".repeat(40_000)
      for (let i = 0; i < 600; i++) store.setHttpCache("owner/repo", `/endpoint/${i}`, "etag", body)
      const before = store.maintain(Date.now() - 1000).bytes

      const after = store.maintain(Date.now() + ISSUE_STORE_RETENTION.httpCacheMaxAgeMs + 1000)
      expect(after.vacuumed).toBe(true)
      expect(after.bytes).toBeLessThan(before / 4)
    } finally {
      store.close()
    }
  })
})

describe("IssueStore event-sourced sync (#521)", () => {
  test("appendIssueEvents inserts distinct rows and dedupes by event_id", () => {
    const store = createStore()
    try {
      const repo = "owner/repo"
      const first = store.appendIssueEvents(repo, [
        {
          id: 1,
          event: "closed",
          created_at: "2026-04-10T10:00:00Z",
          actor: { login: "alice" },
          issue: { number: 42 },
        },
        {
          id: 2,
          event: "reopened",
          created_at: "2026-04-10T11:00:00Z",
          actor: { login: "bob" },
          issue: { number: 42 },
        },
      ])
      expect(first).toBe(2)

      // Replay the same page plus one new event — only the new one inserts.
      const second = store.appendIssueEvents(repo, [
        {
          id: 1,
          event: "closed",
          created_at: "2026-04-10T10:00:00Z",
          actor: { login: "alice" },
          issue: { number: 42 },
        },
        {
          id: 3,
          event: "labeled",
          created_at: "2026-04-10T12:00:00Z",
          actor: { login: "alice" },
          issue: { number: 42 },
        },
      ])
      expect(second).toBe(1)

      const all = store.listIssueEvents<{ id: number }>(repo)
      expect(all).toHaveLength(3)
      expect(all[0]?.eventType).toBe("labeled")
      expect(all[0]?.createdAt).toBe("2026-04-10T12:00:00Z")

      const scoped = store.listIssueEvents(repo, { issueNumber: 42 })
      expect(scoped).toHaveLength(3)

      // Latest timestamp tracks the newest stored event.
      expect(store.getLatestIssueEventTimestamp(repo)).toBe("2026-04-10T12:00:00Z")
    } finally {
      store.close()
    }
  })

  test("sync_cursors stores and replaces per-repo kind values", () => {
    const store = createStore()
    try {
      expect(store.getSyncCursor("owner/repo", "issue_events")).toBeNull()
      store.setSyncCursor("owner/repo", "issue_events", "2026-04-10T10:00:00Z")
      expect(store.getSyncCursor("owner/repo", "issue_events")).toBe("2026-04-10T10:00:00Z")

      store.setSyncCursor("owner/repo", "issue_events", "2026-04-11T10:00:00Z")
      expect(store.getSyncCursor("owner/repo", "issue_events")).toBe("2026-04-11T10:00:00Z")

      // Different kind is isolated.
      expect(store.getSyncCursor("owner/repo", "pr_events")).toBeNull()
    } finally {
      store.close()
    }
  })

  test("migrate cleans up legacy cwd cursors while preserving other cursors and data", () => {
    const dir = join(
      tmpdir(),
      `swiz-issue-store-migrate-${Date.now()}-${Math.random().toString(36).slice(2)}`
    )
    mkdirSync(dir, { recursive: true })
    const dbPath = join(dir, "test.db")

    // Create an initial store with various data including legacy cwd cursors
    const store1 = new IssueStore(dbPath)
    try {
      store1.setSyncCursor("owner/repo-a", "cwd", "/home/user/repo-a")
      store1.setSyncCursor("owner/repo-b", "cwd", "/home/user/repo-b")
      store1.setSyncCursor("owner/repo-a", "last_synced", "2026-01-01T00:00:00Z")
      store1.setSyncCursor("owner/repo-a", "issue_events", "2026-04-10T10:00:00Z")
      store1.upsertIssues("owner/repo-a", [
        { number: 1, title: "Issue 1", state: "open", updatedAt: "2026-01-01T00:00:00Z" },
      ])
      store1.upsertPullRequests("owner/repo-a", [
        { number: 2, title: "PR 2", state: "open", updatedAt: "2026-01-01T00:00:00Z" },
      ])
      store1.setHttpCache("owner/repo-a", "/issues", "etag-123", JSON.stringify([{ id: 1 }]))
      store1.queueMutation("owner/repo-a", {
        type: "comment",
        number: 1,
        body: "Test comment",
      })
    } finally {
      store1.close()
    }

    // Reopen store to trigger migrate()
    const store2 = new IssueStore(dbPath)
    try {
      // Legacy cwd cursors should be removed
      expect(store2.getSyncCursor("owner/repo-a", "cwd")).toBeNull()
      expect(store2.getSyncCursor("owner/repo-b", "cwd")).toBeNull()

      // Other cursors must remain intact
      expect(store2.getSyncCursor("owner/repo-a", "last_synced")).toBe("2026-01-01T00:00:00Z")
      expect(store2.getSyncCursor("owner/repo-a", "issue_events")).toBe("2026-04-10T10:00:00Z")

      // Entities, cache, and pending mutations must remain intact
      expect(store2.getIssue("owner/repo-a", 1)).not.toBeNull()
      expect(store2.getPullRequest("owner/repo-a", 2)).not.toBeNull()
      expect(store2.getHttpCache("owner/repo-a", "/issues")).toEqual({
        etag: "etag-123",
        data: JSON.stringify([{ id: 1 }]),
      })
      expect(store2.pendingCount("owner/repo-a")).toBe(1)
    } finally {
      store2.close()
    }
  })

  test("syncUpstreamState appends new events and advances cursor", async () => {
    const store = createStore()
    try {
      const repo = "owner/repo"
      store.setSyncCursor(repo, "issue_events", "2026-04-10T10:00:00Z")

      const client: GitHubClient = {
        listIssues: async () => [],
        listPullRequests: async () => [],
        listWorkflowRuns: async () => [],
        listIssueComments: async () => null,
        listLabels: async () => [],
        listMilestones: async () => [],
        listBranchWorkflowRuns: async () => null,
        getBranchProtection: async () => null,
        listPullRequestReviews: async () => null,
        listIssueEventsSince: async (_repo: string, sinceIso: string | null) => {
          // The client contract filters by sinceIso — mimic that here.
          const all = [
            {
              id: 10,
              event: "closed" as const,
              created_at: "2026-04-10T09:00:00Z",
              actor: { login: "alice" },
              issue: { number: 1 },
            },
            {
              id: 11,
              event: "reopened" as const,
              created_at: "2026-04-10T12:00:00Z",
              actor: { login: "bob" },
              issue: { number: 1 },
            },
          ]
          return sinceIso ? all.filter((e) => e.created_at > sinceIso) : all
        },
      }

      const result = await syncUpstreamState(repo, "/tmp", { store, client })
      expect(result.events.inserted).toBe(1)
      expect(result.events.cursor).toBe("2026-04-10T12:00:00Z")
      expect(store.getSyncCursor(repo, "issue_events")).toBe("2026-04-10T12:00:00Z")

      const stored = store.listIssueEvents(repo)
      expect(stored).toHaveLength(1)
      expect(stored[0]?.eventId).toBe(11)
    } finally {
      store.close()
    }
  })

  test("syncUpstreamState leaves cursor unchanged when client returns null", async () => {
    const store = createStore()
    try {
      const repo = "owner/repo"
      store.setSyncCursor(repo, "issue_events", "2026-04-09T10:00:00Z")

      const client: GitHubClient = {
        listIssues: async () => [],
        listPullRequests: async () => [],
        listWorkflowRuns: async () => [],
        listIssueComments: async () => null,
        listLabels: async () => [],
        listMilestones: async () => [],
        listBranchWorkflowRuns: async () => null,
        getBranchProtection: async () => null,
        listPullRequestReviews: async () => null,
        listIssueEventsSince: async () => null, // API error path
      }

      const result = await syncUpstreamState(repo, "/tmp", { store, client })
      expect(result.events.inserted).toBe(0)
      expect(result.events.cursor).toBeNull()
      // Cursor preserved for next-sync retry.
      expect(store.getSyncCursor(repo, "issue_events")).toBe("2026-04-09T10:00:00Z")
    } finally {
      store.close()
    }
  })

  test("syncUpstreamState writes last_synced cursor and no cwd cursor after sync", async () => {
    const store = createStore()
    try {
      const repo = "owner/repo"
      const cwd = "/home/user/my-repo"

      const client: GitHubClient = {
        listIssues: async () => [],
        listPullRequests: async () => [],
        listWorkflowRuns: async () => [],
        listIssueComments: async () => null,
        listLabels: async () => [],
        listMilestones: async () => [],
        listBranchWorkflowRuns: async () => null,
        getBranchProtection: async () => null,
        listPullRequestReviews: async () => null,
        listIssueEventsSince: async () => [],
      }

      const before = Date.now()
      await syncUpstreamState(repo, cwd, { store, client })
      const after = Date.now()

      const lastSynced = store.getSyncCursor(repo, "last_synced")
      expect(lastSynced).not.toBeNull()
      const ts = new Date(lastSynced!).getTime()
      expect(ts).toBeGreaterThanOrEqual(before)
      expect(ts).toBeLessThanOrEqual(after)

      expect(store.getSyncCursor(repo, "cwd")).toBeNull()
    } finally {
      store.close()
    }
  })

  test("syncUpstreamState does not advance cursors or set fetchOk when cancelled via AbortSignal", async () => {
    const store = createStore()
    try {
      const repo = "owner/repo"
      const cwd = "/home/user/my-repo"

      const controller = new AbortController()
      controller.abort()

      const client: GitHubClient = {
        listIssues: async () => [{ number: 1, title: "Test", state: "open" }],
        listPullRequests: async () => [],
        listWorkflowRuns: async () => [],
        listIssueComments: async () => null,
        listLabels: async () => [],
        listMilestones: async () => [],
        listBranchWorkflowRuns: async () => null,
        getBranchProtection: async () => null,
        listPullRequestReviews: async () => null,
        listIssueEventsSince: async () => [],
      }

      const result = await syncUpstreamState(repo, cwd, {
        store,
        client,
        signal: controller.signal,
      })

      expect(result.fetchOk).toBe(false)
      expect(store.getSyncCursor(repo, "last_synced")).toBeNull()
      expect(store.getSyncCursor(repo, "cwd")).toBeNull()
      expect(store.getSyncCursor(repo, "issue_events")).toBeNull()
    } finally {
      store.close()
    }
  })

  test("GhCliGitHubClient and fetch helpers respect AbortSignal", async () => {
    const controller = new AbortController()
    controller.abort()

    const client = new GhCliGitHubClient(undefined, controller.signal)
    expect(await client.listIssues("/tmp", "open")).toBeNull()
    expect(await client.listPullRequests("/tmp", "open")).toBeNull()
    expect(await client.listWorkflowRuns("/tmp")).toBeNull()
    expect(await client.listIssueComments("/tmp", 1)).toBeNull()
    expect(await client.listPullRequestReviews("/tmp", 1)).toBeNull()
    expect(await client.listLabels("/tmp")).toBeNull()
    expect(await client.listMilestones("/tmp")).toBeNull()
    expect(await client.listBranchWorkflowRuns("/tmp", "main")).toBeNull()
    expect(await client.getBranchProtection("/tmp", "main")).toBeNull()
    expect(await client.listIssueEventsSince("owner/repo", null)).toBeNull()
    expect(
      await tryRestFallback(["issue", "list"], "/tmp", undefined, undefined, controller.signal)
    ).toBeNull()
    expect(await fetchGhJson(["issue", "list"], "/tmp", undefined, controller.signal)).toBeNull()
  })
})

describe("open list pagination", () => {
  /** Build `count` REST issue rows starting at `start`; every `prEvery`-th row is a PR. */
  function buildRestRows(start: number, count: number, prEvery = 0): unknown[] {
    return Array.from({ length: count }, (_, i) => {
      const number = start + i
      const row: Record<string, unknown> = {
        number,
        title: `Issue ${number}`,
        state: "open",
        updated_at: "2024-06-01T00:00:00Z",
        user: { login: "alice" },
        assignees: [],
        labels: [],
      }
      if (prEvery > 0 && i % prEvery === 0) {
        row.pull_request = { url: `https://api.github.com/pulls/${number}` }
      }
      return row
    })
  }

  function pageOf(endpoint: string): number {
    const query = endpoint.split("?", 2)[1] ?? ""
    return Number.parseInt(new URLSearchParams(query).get("page") ?? "1", 10)
  }

  test("derives a page plan from the --limit row budget", () => {
    const paged = ghListToRestFallback(["issue", "list", "--state", "open", "--limit", "1000"])!
    expect(paged.paginate).toEqual({ perPage: 100, maxPages: 10 })

    const single = ghListToRestFallback(["issue", "list", "--state", "closed", "--limit", "30"])!
    expect(single.paginate).toEqual({ perPage: 30, maxPages: 1 })
  })

  test("concatenates pages until one comes back short, and PR rows do not cost issue slots", async () => {
    const store = createStore()
    const releaseMutex = await lockBunSpawn()
    const originalSpawn = Bun.spawn
    const requestedPages: number[] = []

    // Page 1 carries 10 PR rows among its 100; without paging past them those
    // 10 issues would be lost at the boundary.
    const pages: Record<number, unknown[]> = {
      1: buildRestRows(1, 100, 10),
      2: buildRestRows(101, 100),
      3: buildRestRows(201, 50),
    }

    // @ts-expect-error - Mocking Bun.spawn
    Bun.spawn = (args: string[]) => {
      const endpoint = args[args.length - 1] ?? ""
      const page = pageOf(endpoint)
      requestedPages.push(page)
      return createMockSpawnResult(JSON.stringify(pages[page] ?? []))
    }

    try {
      const { tryRestFallback } = await import("./issue-store-rest-fallback.ts")
      const result = await tryRestFallback<any[]>(
        ["issue", "list", "--state", "open", "--limit", "1000"],
        "/tmp",
        store
      )

      expect(requestedPages).toEqual([1, 2, 3])
      // 100 rows - 10 PRs, then 100, then the short final page of 50.
      expect(result).not.toBeNull()
      expect(result!.length).toBe(240)
      expect(result!.some((issue) => issue.number === 250)).toBe(true)
      expect(result!.some((issue) => issue.number === 1)).toBe(false)
    } finally {
      Bun.spawn = originalSpawn
      releaseMutex()
    }
  })

  test("stops after one request when the first page is already short", async () => {
    const store = createStore()
    const releaseMutex = await lockBunSpawn()
    const originalSpawn = Bun.spawn
    let requests = 0

    // @ts-expect-error - Mocking Bun.spawn
    Bun.spawn = () => {
      requests++
      return createMockSpawnResult(JSON.stringify(buildRestRows(1, 3)))
    }

    try {
      const { tryRestFallback } = await import("./issue-store-rest-fallback.ts")
      const result = await tryRestFallback<any[]>(
        ["issue", "list", "--state", "open", "--limit", "1000"],
        "/tmp",
        store
      )

      expect(requests).toBe(1)
      expect(result!.length).toBe(3)
    } finally {
      Bun.spawn = originalSpawn
      releaseMutex()
    }
  })

  test("returns null when a later page fails rather than a truncated backlog", async () => {
    const store = createStore()
    const releaseMutex = await lockBunSpawn()
    const originalSpawn = Bun.spawn

    // @ts-expect-error - Mocking Bun.spawn
    Bun.spawn = (args: string[]) => {
      const page = pageOf(args[args.length - 1] ?? "")
      if (page === 1) return createMockSpawnResult(JSON.stringify(buildRestRows(1, 100)))
      return createMockSpawnResult("", "server error", 1)
    }

    try {
      const { tryRestFallback } = await import("./issue-store-rest-fallback.ts")
      const result = await tryRestFallback<any[]>(
        ["issue", "list", "--state", "open", "--limit", "1000"],
        "/tmp",
        store
      )

      // Null hands the read to the gh CLI fallback, which paginates for itself.
      expect(result).toBeNull()
    } finally {
      Bun.spawn = originalSpawn
      releaseMutex()
    }
  })
})
