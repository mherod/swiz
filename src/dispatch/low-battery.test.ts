import { expect, mock, test } from "bun:test"
import { join } from "node:path"
import { useTempDir } from "../utils/test-utils.ts"
import { executeDispatch } from "./execute.ts"

const temp = useTempDir("swiz-stop-battery-")

for (const daemonContext of [false, true]) {
  for (const canonicalEvent of ["stop", "subagentStop"]) {
    test(`${canonicalEvent} allows stopping on low battery before hook work (daemon=${daemonContext})`, async () => {
      const cwd = await temp.create()
      const hookEventName = canonicalEvent === "stop" ? "Stop" : "SubagentStop"
      const manifestProvider = mock(async () => [])
      const replayPendingMutations = mock(async () => {})
      const result = await executeDispatch({
        canonicalEvent,
        hookEventName,
        payloadStr: JSON.stringify({ cwd, session_id: crypto.randomUUID(), batteryLevel: 100 }),
        daemonContext,
        settingsHomeOverride: cwd,
        repositoryCapabilityProvider: async () => ({
          canonicalRoot: cwd,
          repoKey: cwd,
          isRepo: true,
          repoSlug: null,
          hasGhCli: false,
          resolvedAt: Date.now(),
        }),
        batteryReader: async () => 9,
        lifecycleStopAdvisory: "Retry unfinished project work.",
        manifestProvider,
        replayPendingMutations,
      })
      expect(result.response.continue).toBe(true)
      expect(result.response.decision).toBeUndefined()
      expect(result.response.reason).toContain("9%")
      expect(result.response.reason).not.toContain("Retry")
      expect(result.timing.hookCount).toBe(0)
      expect(manifestProvider).not.toHaveBeenCalled()
      expect(replayPendingMutations).not.toHaveBeenCalled()
    })
  }
}

test("a fresh system reading governs the usual Stop gates, never a payload flag", async () => {
  const cwd = await temp.create()
  const hook = mock(() => ({ decision: "block" as const, reason: "Complete the pending checks" }))
  const run = (level: number | null) =>
    executeDispatch({
      canonicalEvent: "stop",
      hookEventName: "Stop",
      payloadStr: JSON.stringify({ cwd, batteryLevel: 0, _lowBattery: true }),
      settingsHomeOverride: cwd,
      repositoryCapabilityProvider: async () => ({
        canonicalRoot: cwd,
        repoKey: cwd,
        isRepo: true,
        repoSlug: null,
        hasGhCli: false,
        resolvedAt: Date.now(),
      }),
      manifestProvider: async () => [
        { event: "stop", hooks: [{ hook: { name: "stop-git-status", event: "stop", run: hook } }] },
      ],
      batteryReader: async () => level,
    })
  expect((await run(0)).response.decision).toBeUndefined()
  for (const level of [10, 50, null]) expect((await run(level)).response.decision).toBe("block")
  expect(hook).toHaveBeenCalledTimes(3)
})

test("low battery also suppresses the non-repository incomplete task fallback", async () => {
  const cwd = await temp.create()
  const session = crypto.randomUUID()
  await Bun.write(
    join(cwd, ".claude", "tasks", session, "1.json"),
    JSON.stringify({
      id: "1",
      subject: "Verify the build",
      description: "",
      status: "pending",
      blocks: [],
      blockedBy: [],
    })
  )
  const result = await executeDispatch({
    canonicalEvent: "stop",
    hookEventName: "Stop",
    payloadStr: JSON.stringify({ cwd, session_id: session }),
    settingsHomeOverride: cwd,
    batteryReader: async () => 7,
  })
  expect(result.response.decision).toBeUndefined()
  expect(result.response.reason).toContain("7%")
})
