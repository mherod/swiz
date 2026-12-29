import { expect, test } from "bun:test"
import { GhCallLimitReached } from "../../gh-call-window.ts"
import { GithubConnectionError } from "../../github-incident.ts"
import { GithubNetworkError } from "../../github-network.ts"
import { CiWatchRegistry } from "./ci-watch-registry.ts"

test("a webhook finishing an in-flight CI check wins over a late proxy rejection", async () => {
  const started = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<never>()
  const conclusions: string[] = []
  const registry = new CiWatchRegistry({
    pollMs: 1_000,
    fetchRun: async () => {
      started.resolve()
      return reply.promise
    },
    notify: async (watch) => {
      conclusions.push(watch.conclusion)
    },
  })
  try {
    const sha = "c".repeat(40)
    registry.start("/fixture", sha)
    await started.promise
    expect(await registry.handleWebhookConclusion(sha, "success", 42)).toBe(1)
    reply.reject(new GithubNetworkError("policy"))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(conclusions).toEqual(["success"])
    expect(registry.listActive()).toHaveLength(0)
  } finally {
    registry.close()
  }
})

test("a denied CI lookup ends once without a pass or fail verdict", async () => {
  const completed = Promise.withResolvers<string>()
  let attempts = 0
  const registry = new CiWatchRegistry({
    pollMs: 1_000,
    fetchRun: async () => {
      attempts++
      throw new GithubNetworkError("policy")
    },
    notify: async (watch) => completed.resolve(watch.conclusion),
  })
  try {
    registry.start("/fixture", "a".repeat(40))
    expect(await completed.promise).toBe("verification unavailable")
    expect(attempts).toBe(1)
    expect(registry.listActive()).toHaveLength(0)
  } finally {
    registry.close()
  }
})

test.each([
  new GithubConnectionError("GitHub is unavailable"),
  new GithubNetworkError("proxy"),
  new GhCallLimitReached(),
])(
  "CI watches survive an incident and report the recovered conclusion: %s",
  async (incident) => {
    const failed = Promise.withResolvers<void>()
    const completed = Promise.withResolvers<string>()
    let attempts = 0
    const registry = new CiWatchRegistry({
      pollMs: 1_000,
      fetchRun: async () => {
        attempts++
        if (attempts === 1) {
          failed.resolve()
          throw incident
        }
        return { databaseId: 42, status: "completed", conclusion: "success" }
      },
      notify: async (watch) => completed.resolve(watch.conclusion),
    })
    try {
      registry.start("/fixture", "a".repeat(40))
      await failed.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(registry.listActive()).toHaveLength(1)
      expect(registry.listActive()[0]?.runId).toBeNull()
      expect(await completed.promise).toBe("success")
      expect(attempts).toBe(2)
      expect(registry.listActive()).toHaveLength(0)
    } finally {
      registry.close()
    }
  },
  10_000
)
