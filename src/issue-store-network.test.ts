import { afterEach, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { UpstreamSyncRegistry } from "./commands/daemon/upstream-sync.ts"
import { assertSyncAccepted } from "./commands/issue/operations.ts"
import { getGhCallWindowStats } from "./gh-call-window.ts"
import { githubIdentities } from "./github-identity.ts"
import { GithubNetworkError } from "./github-network.ts"
import { type GitHubClient, IssueStore } from "./issue-store.ts"
import { replayPendingMutations } from "./issue-store-replay.ts"
import { syncUpstreamState } from "./issue-store-sync.ts"
import { useTempDir } from "./utils/test-utils.ts"

const temp = useTempDir("swiz-network-sync-")
const repo = "fixture/example"
const stores: IssueStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

async function setup() {
  const cwd = await temp.create()
  await Bun.write(join(cwd, ".swiz/config.json"), JSON.stringify({ defaultBranch: "main" }))
  const store = new IssueStore(join(cwd, "issues.db"))
  stores.push(store)
  const client: GitHubClient = {
    listIssues: async (_, state) =>
      state === "open" ? [{ number: 9, title: "original", updatedAt: "2026-01-01" }] : [],
    listPullRequests: async () => [],
    listWorkflowRuns: async () => [],
    listLabels: async () => [],
    listMilestones: async () => [],
    listBranchWorkflowRuns: async () => [],
    getBranchProtection: async () => null,
    listIssueEventsSince: async () => [],
    listPullRequestReviews: async () => [],
    listIssueComments: async () => [{ id: 1, body: "cached" }],
  }
  const sync = () => syncUpstreamState(repo, cwd, { store, client, forceComments: true })
  return { cwd, store, client, sync }
}

test.each(["listIssues", "listIssueComments"] as const)(
  "a refusal during %s preserves data and freshness without triggering writes",
  async (endpoint) => {
    const { cwd, store, client, sync } = await setup()
    const registry = new UpstreamSyncRegistry({
      resolveSlug: async () => repo,
      resolveFork: async () => null,
      store,
      sync,
    })
    try {
      await registry.register(cwd)
      expect((await registry.syncNow(cwd))?.fetchOk).toBe(true)
      const lastSyncAt = registry.findActiveForCwd(cwd)?.lastSyncAt
      store.setSyncCursor(repo, "last_synced", "earlier")
      using pending = spyOn(store, "pendingCount")
      const blocked = spyOn(client, endpoint).mockRejectedValueOnce(
        new GithubNetworkError("policy")
      )
      const refused = await registry.syncNow(cwd)
      expect(refused).toMatchObject({ fetchOk: false, networkFailure: "policy" })
      expect(() => assertSyncAccepted(refused!)).toThrow(GithubNetworkError)
      expect(registry.findActiveForCwd(cwd)?.lastSyncAt).toBe(lastSyncAt)
      expect(registry.findActiveForCwd(cwd)?.lastResult?.fetchOk).toBe(false)
      expect(store.getSyncCursor(repo, "last_synced")).toBe("earlier")
      expect(store.listIssues(repo)).toHaveLength(1)
      expect(store.listIssueComments(repo, 9)).toEqual([{ id: 1, body: "cached" }])
      expect(pending).not.toHaveBeenCalled()
      expect(blocked).toHaveBeenCalledTimes(1)
      blocked.mockRestore()
      expect((await registry.syncNow(cwd))?.fetchOk).toBe(true)
      expect(store.getSyncCursor(repo, "last_synced")).not.toBe("earlier")
      expect(pending).toHaveBeenCalledTimes(1)
    } finally {
      registry.close()
    }
  }
)

test("a refused optional fork lookup leaves the registered repository available", async () => {
  const { cwd, store, sync } = await setup()
  const registry = new UpstreamSyncRegistry({
    resolveSlug: async () => repo,
    resolveFork: async () => {
      throw new GithubNetworkError("policy")
    },
    store,
    sync,
  })
  try {
    expect(await registry.register(cwd)).toMatchObject({ registered: true })
    expect(registry.listActive().map((item) => item.repo)).toEqual([repo])
    expect((await registry.syncNow(cwd))?.fetchOk).toBe(true)
  } finally {
    registry.close()
  }
})

test("a denied identity check pauses the current replay without spending write attempts", async () => {
  const { cwd, store } = await setup()
  const verify = spyOn(githubIdentities, "resolve").mockRejectedValue(
    new GithubNetworkError("authentication")
  )
  try {
    for (const number of [9, 10]) store.queueMutation(repo, { type: "close", number })
    const before = store.getPendingMutations(repo)
    const result = await replayPendingMutations(repo, cwd, store, 1)
    expect(result).toEqual({
      replayed: 0,
      failed: 0,
      discarded: 0,
      networkFailure: "authentication",
    })
    expect(verify).toHaveBeenCalledTimes(1)
    expect(store.getPendingMutations(repo)).toEqual(before)
    expect(getGhCallWindowStats().incident).toBeUndefined()
  } finally {
    verify.mockRestore()
  }
})
