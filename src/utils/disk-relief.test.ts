import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { fixLowDisk, runDiskDoctor } from "../commands/doctor/disk.ts"
import { preToolUseDeny } from "../SwizHook.ts"
import {
  type ReliefRuntime,
  runDiskRelief,
  startDiskRelief,
  withDiskRelief,
} from "./disk-relief.ts"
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
      "echo started",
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

/** Collects what a command prints. */
function screen() {
  const decoder = new TextDecoder()
  let text = ""
  const write = (chunk: string | Uint8Array) => {
    text += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
  }
  return { write, text: () => text }
}

describe("a requested cleanup", () => {
  test("shows progress while it runs, and is the only run", async () => {
    const { runtime, readCalls, release } = await fixture({ hold: true })
    const { write, text } = screen()
    const run = runDiskRelief(runtime, "/work/my app", write)
    try {
      await waitFor(async () => text().includes("started"))
      expect(text()).not.toContain("cleaned")
      expect(await startDiskRelief("/work", runtime)).toContain("already freeing disk space")
      const second = runDiskRelief(runtime, "/work", write)
      await expect(second).rejects.toThrow("already freeing disk space")
    } finally {
      await release()
    }
    await run
    expect(text()).toBe("started\ncleaned\n")
    expect(await readCalls()).toEqual(["1|/work/my app"])
  })

  test("ignores the cooldown and the minimum, then starts a new cooldown", async () => {
    const { runtime, readCalls } = await fixture()
    const roomy = { ...runtime, freeBytes: async () => MIN_FREE_DISK_BYTES * 1.5 }
    await runDiskDoctor(["--fix"], screen().write, roomy)
    await runDiskDoctor(["--fix"], screen().write, roomy)
    expect(await startDiskRelief("/work", runtime)).toContain("0 min ago and space is still low")
    expect(await readCalls()).toHaveLength(2)
  })

  test("reports a run that stopped early", async () => {
    const { runtime } = await fixture()
    const stopped = (script: string) =>
      runDiskRelief({ ...runtime, command: ["/bin/bash", "-c", script] }, "/work", screen().write)
    await expect(stopped("exit 3")).rejects.toThrow("stopped early (exit 3)")
    await expect(stopped("kill -TERM $$")).rejects.toThrow("stopped early (SIGTERM)")
  })
})

describe("swiz doctor disk", () => {
  test("--fix runs the cleanup for this project", async () => {
    const { runtime, readCalls } = await fixture()
    const { write, text } = screen()
    await runDiskDoctor(["--fix"], write, runtime)
    expect(text()).toContain("cleaned")
    expect(await readCalls()).toEqual([`1|${process.cwd()}`])
  })

  test("--fix with enough space leaves the automatic cleanup ready to start", async () => {
    const { runtime } = await fixture()
    const { write, text } = screen()
    const roomy = { ...runtime, freeBytes: async () => 2 * MIN_FREE_DISK_BYTES }
    await runDiskDoctor(["--fix"], write, roomy)
    expect(text()).toBe("Removed nothing. 10.00GB is free, and cleanup stops at 10.00GB.\n")
    expect(await startDiskRelief("/work", runtime)).toContain("Swiz started")
  })

  test("--fix stops when free space cannot be read", async () => {
    const { runtime, readCalls } = await fixture()
    const unreadable = { ...runtime, freeBytes: async () => null }
    const run = runDiskDoctor(["--fix"], screen().write, unreadable)
    await expect(run).rejects.toThrow("nothing was removed")
    expect(await readCalls()).toEqual([])
  })

  test.each([[["--dry-run"]], [["--fix", "--dry-run"]], [["--fix", "--fix"]], [["fix"]]])(
    "refuses %j without removing anything",
    async (args) => {
      const { runtime, readCalls } = await fixture()
      await expect(runDiskDoctor(args, screen().write, runtime)).rejects.toThrow("Usage:")
      expect(await readCalls()).toEqual([])
    }
  )

  test.each([[[]], [["--fix"]]])("%j stops when the cleanup is unavailable", async (args) => {
    await expect(runDiskDoctor(args, screen().write)).rejects.toThrow("only on macOS")
  })
})

describe("swiz doctor --fix", () => {
  test("cleans up first when space is low", async () => {
    const { runtime, readCalls } = await fixture()
    const { write, text } = screen()
    await fixLowDisk(write, runtime)
    expect(text()).toContain("free. Removing old temp files and caches first.")
    expect(text()).toEndWith("cleaned\n")
    expect(await readCalls()).toHaveLength(1)
  })

  test.each([MIN_FREE_DISK_BYTES, null])("leaves the disk alone at %p", async (free) => {
    const { runtime, readCalls } = await fixture()
    const { write, text } = screen()
    await fixLowDisk(write, { ...runtime, freeBytes: async () => free })
    expect(text()).toBe("")
    expect(await readCalls()).toEqual([])
  })

  test("carries on when the cleanup fails", async () => {
    const { runtime } = await fixture()
    const { write, text } = screen()
    await fixLowDisk(write, { ...runtime, command: ["/bin/bash", "-c", "exit 3"] })
    expect(text()).toContain("Could not free disk space")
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
