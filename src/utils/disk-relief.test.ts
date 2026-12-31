import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { preToolUseDeny } from "../SwizHook.ts"
import { type ReliefRuntime, startDiskRelief, withDiskRelief } from "./disk-relief.ts"
import { MIN_FREE_DISK_BYTES } from "./disk-space.ts"
import type { ResourceReadings } from "./launch-resources.ts"
import { useTempDir } from "./test-utils.ts"

// Every test starts a stand-in script inside a temporary home instead of a real cleanup.
const tmp = useTempDir("swiz-disk-relief-")
const MINUTE = 60_000

async function fixture({ hold = false } = {}) {
  const home = await tmp.create()
  const calls = join(home, "calls")
  const release = join(home, "release")
  const script = join(home, "run.sh")
  await Bun.write(
    script,
    [
      `echo "$#|$1" >> "${calls}"`,
      // Keep the stand-in alive until this file exists.
      hold ? `until [ -e "${release}" ]; do sleep 0.05; done` : "",
      "echo cleaned",
    ].join("\n")
  )
  const clock = { now: 1_800_000_000_000 }
  const runtime: ReliefRuntime = {
    home,
    command: ["/bin/bash", script],
    freeBytes: () => Promise.resolve(MIN_FREE_DISK_BYTES - 1),
    now: () => clock.now,
  }
  const readCalls = async () =>
    (await Bun.file(calls).exists()) ? (await Bun.file(calls).text()).trim().split("\n") : []
  return { home, runtime, clock, readCalls, release: () => Bun.write(release, "") }
}

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition was not met in time")
    await Bun.sleep(20)
  }
}

const logText = (home: string) =>
  Bun.file(join(home, ".swiz/disk-relief.log"))
    .text()
    .catch(() => "")

describe("automatic disk relief", () => {
  test("starts one run for the blocked project and logs it", async () => {
    const { home, runtime, readCalls } = await fixture()
    expect(await startDiskRelief("/work/my app", runtime)).toContain("Swiz started freeing")
    await waitFor(async () => (await logText(home)).includes("cleaned"))
    expect(await readCalls()).toEqual(["1|/work/my app"])
  })

  test("concurrent denials share one run", async () => {
    const { runtime, readCalls, release } = await fixture({ hold: true })
    const notes = await Promise.all([1, 2, 3].map(() => startDiskRelief("/work", runtime)))
    try {
      expect(notes.filter((note) => note?.includes("Swiz started"))).toHaveLength(1)
      expect(notes.filter((note) => note?.includes("already freeing disk space"))).toHaveLength(2)
      await waitFor(async () => (await readCalls()).length > 0)
      expect(await readCalls()).toHaveLength(1)
    } finally {
      await release()
    }
  })

  test("waits out the cooldown before starting again", async () => {
    const { home, runtime, clock, readCalls } = await fixture()
    await startDiskRelief("/work", runtime)
    await waitFor(async () => (await logText(home)).includes("cleaned"))
    // Past the longest run, so a reused pid cannot be mistaken for this one.
    clock.now += 29 * MINUTE
    const note = await startDiskRelief("/work", runtime)
    expect(note).toContain("29 min ago and space is still low")
    expect(note).toContain("disk-relief.log")
    expect(await readCalls()).toHaveLength(1)
    clock.now += MINUTE
    expect(await startDiskRelief("/work", runtime)).toContain("Swiz started")
    await waitFor(async () => (await readCalls()).length === 2)
  })

  test.each([
    ["healthy", MIN_FREE_DISK_BYTES],
    ["unreadable", null],
  ])("leaves a %s home volume alone", async (_, free) => {
    const { runtime, readCalls } = await fixture()
    expect(await startDiskRelief("/work", { ...runtime, freeBytes: async () => free })).toBeNull()
    expect(await readCalls()).toEqual([])
  })

  test("the live runtime is disabled under test", async () => {
    expect(process.env.NODE_ENV).toBe("test")
    expect(await startDiskRelief("/work")).toBeNull()
  })
})

describe("low disk denials", () => {
  const low: ResourceReadings = { disk: [{ bytes: 1, status: "low" }], memory: [] }
  const reasonOf = (output: Awaited<ReturnType<typeof withDiskRelief>>) =>
    "hookSpecificOutput" in output ? output.hookSpecificOutput?.permissionDecisionReason : undefined

  test("lead with the cleanup and stay denied", async () => {
    const { runtime } = await fixture()
    const output = await withDiskRelief(preToolUseDeny("Low disk space."), low, "/work", runtime)
    expect(output).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
    expect(reasonOf(output)).toStartWith("**Swiz started freeing disk space")
    expect(reasonOf(output)).toContain("Low disk space.")
  })

  test("still start a cleanup when the project is unknown", async () => {
    const { runtime, readCalls } = await fixture()
    await withDiskRelief(preToolUseDeny("Low disk space."), low, undefined, runtime)
    await waitFor(async () => (await readCalls()).length > 0)
    expect(await readCalls()).toEqual(["1|"])
  })

  test.each([
    ["memory is short", { disk: [{ bytes: 9, status: "ok" }], memory: [] }],
    ["the disk reading failed", { disk: [{ bytes: null, status: "unavailable" }], memory: [] }],
  ] satisfies [string, ResourceReadings][])("do not clean when %s", async (_, readings) => {
    const { runtime, readCalls } = await fixture()
    const denial = preToolUseDeny("Blocked.")
    expect(await withDiskRelief(denial, readings, "/work", runtime)).toEqual(denial)
    expect(await readCalls()).toEqual([])
  })

  test("survive a cleanup failure", async () => {
    const { runtime } = await fixture()
    const denial = preToolUseDeny("Low disk space.")
    const broken = { ...runtime, freeBytes: () => Promise.reject(new Error("probe failed")) }
    expect(await withDiskRelief(denial, low, "/work", broken)).toEqual(denial)
  })
})
