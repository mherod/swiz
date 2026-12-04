import { expect, test } from "bun:test"
import { GhCallLimitReached } from "../../gh-call-window.ts"
import { GithubConnectionError } from "../../github-incident.ts"
import { CiWatchRegistry } from "./ci-watch-registry.ts"

test.each([
  new GithubConnectionError("GitHub is unavailable"),
  new GhCallLimitReached(),
])("CI watches survive an incident and report the recovered conclusion: %s", async (incident) => {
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
}, 10_000)
