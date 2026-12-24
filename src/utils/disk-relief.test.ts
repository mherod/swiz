import { describe, expect, test } from "bun:test"
import { chmod, mkdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import { preToolUseDeny } from "../SwizHook.ts"
import { type ReliefRuntime, startDiskRelief, withDiskRelief } from "./disk-relief.ts"
import { MIN_FREE_DISK_BYTES } from "./disk-space.ts"
import type { ResourceReadings } from "./launch-resources.ts"
import { useTempDir } from "./test-utils.ts"

// Every test uses a stand-in Mole inside a temporary home. Nothing here can reach
// the installed one.
const tmp = useTempDir("swiz-disk-relief-")
const MINUTE = 60_000
const SOURCES = {
  "user.sh": "${MOLE_SKIP_TRASH_CLEANUP:-0}",
  "apps.sh": "${MOLE_CLAUDE_VM_ORPHAN_AGE_DAYS:-7}",
  "dev.sh": 'STATUS="explicit-invalid"',
}

interface Fixture {
  banner?: string
  sources?: Partial<typeof SOURCES>
  /** Keep the stand-in alive until this file exists. */
  hold?: boolean
}

async function fixture({ banner = "Mole version 1.56.1", sources = SOURCES, hold }: Fixture = {}) {
  const home = await tmp.create()
  const root = join(home, "Cellar/mole/libexec")
  await mkdir(join(root, "lib/clean"), { recursive: true })
  for (const [name, text] of Object.entries(sources)) {
    await Bun.write(join(root, "lib/clean", name), text)
  }
  const calls = join(home, "calls")
  const release = join(home, "release")
  const script = join(root, "mole")
  await Bun.write(
    script,
    [
      "#!/bin/bash",
      `if [ "$1" = "--version" ]; then printf '\\n%s\\n' "${banner}"; exit 0; fi`,
      `echo "$*|$MOLE_SKIP_TRASH_CLEANUP|$DEVELOPER_DIR|$MOLE_CLAUDE_VM_ORPHAN_AGE_DAYS|\${MOLE_DRY_RUN-unset}|$PWD" >> "${calls}"`,
      hold ? `until [ -e "${release}" ]; do sleep 0.05; done` : "",
      "echo cleaned",
    ].join("\n")
  )
  await chmod(script, 0o755)
  const mo = join(home, "mo")
  await symlink(script, mo)
  const clock = { now: 1_800_000_000_000 }
  const runtime: ReliefRuntime = {
    home,
    molePaths: [join(home, "missing"), mo],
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
  test("runs a real clean once with every safeguard set", async () => {
    const { home, runtime, readCalls } = await fixture()
    const previous = process.env.MOLE_DRY_RUN
    process.env.MOLE_DRY_RUN = "1"
    try {
      expect(await startDiskRelief(runtime)).toContain("Swiz started `mo clean`")
    } finally {
      if (previous === undefined) delete process.env.MOLE_DRY_RUN
      else process.env.MOLE_DRY_RUN = previous
    }
    await waitFor(async () => (await logText(home)).includes("cleaned"))
    const calls = await readCalls()
    expect(calls).toHaveLength(1)
    const [args, trash, developerDir, vmAge, dryRun, cwd] = calls[0]!.split("|")
    expect({ args, trash, developerDir, vmAge, dryRun }).toEqual({
      args: "clean",
      trash: "1",
      developerDir: "/var/empty",
      vmAge: "36500",
      dryRun: "unset",
    })
    expect(cwd).toEndWith(home)
  })

  test("concurrent denials share one running clean", async () => {
    const { runtime, readCalls, release } = await fixture({ hold: true })
    const notes = await Promise.all([1, 2, 3].map(() => startDiskRelief(runtime)))
    try {
      expect(notes.filter((note) => note?.includes("Swiz started"))).toHaveLength(1)
      expect(notes.filter((note) => note?.includes("already freeing space"))).toHaveLength(2)
      await waitFor(async () => (await readCalls()).length > 0)
      expect(await readCalls()).toHaveLength(1)
    } finally {
      await release()
    }
  })

  test("waits out the cooldown before cleaning again", async () => {
    const { home, runtime, clock, readCalls } = await fixture()
    await startDiskRelief(runtime)
    await waitFor(async () => (await logText(home)).includes("cleaned"))
    // Past the longest run, so a reused pid cannot be mistaken for the clean.
    clock.now += 29 * MINUTE
    const note = await startDiskRelief(runtime)
    expect(note).toContain("29 min ago and space is still low")
    expect(note).toContain("disk-relief.log")
    expect(await readCalls()).toHaveLength(1)
    clock.now += MINUTE
    expect(await startDiskRelief(runtime)).toContain("Swiz started")
    await waitFor(async () => (await readCalls()).length === 2)
  })

  test.each([
    ["another tool named mo", { banner: "mo 3.0.5 (Mustache templates in bash)" }],
    ["a Mole that cannot skip Trash", { sources: { ...SOURCES, "user.sh": "clean_trash" } }],
    ["a Mole that cannot keep simulators", { sources: { ...SOURCES, "dev.sh": "simctl" } }],
    ["a Mole that cannot keep Claude VMs", { sources: { ...SOURCES, "apps.sh": "rm" } }],
    ["a mo without Mole's source tree", { sources: {} }],
  ] satisfies [string, Fixture][])("never cleans with %s", async (_, options) => {
    const { home, runtime, readCalls } = await fixture(options)
    expect(await startDiskRelief(runtime)).toBeNull()
    expect(await readCalls()).toEqual([])
    // An unusable binary must not consume the cooldown.
    expect(await Bun.file(join(home, ".swiz/disk-relief.json")).exists()).toBe(false)
  })

  test("does nothing without Mole installed", async () => {
    const { home, runtime } = await fixture()
    expect(await startDiskRelief({ ...runtime, molePaths: [join(home, "missing")] })).toBeNull()
  })

  test.each([
    ["healthy", MIN_FREE_DISK_BYTES],
    ["unreadable", null],
  ])("leaves a %s home volume alone", async (_, free) => {
    const { runtime, readCalls } = await fixture()
    expect(await startDiskRelief({ ...runtime, freeBytes: async () => free })).toBeNull()
    expect(await readCalls()).toEqual([])
  })

  test("the live runtime is disabled under test", async () => {
    expect(process.env.NODE_ENV).toBe("test")
    expect(await startDiskRelief()).toBeNull()
  })
})

describe("low disk denials", () => {
  const low: ResourceReadings = { disk: [{ bytes: 1, status: "low" }], memory: [] }
  const reasonOf = (output: Awaited<ReturnType<typeof withDiskRelief>>) =>
    "hookSpecificOutput" in output ? output.hookSpecificOutput?.permissionDecisionReason : undefined

  test("lead with the cleanup and stay denied", async () => {
    const { runtime } = await fixture()
    const output = await withDiskRelief(preToolUseDeny("Low disk space."), low, runtime)
    expect(output).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
    expect(reasonOf(output)).toStartWith("**Swiz started `mo clean`")
    expect(reasonOf(output)).toContain("Low disk space.")
  })

  test.each([
    ["memory is short", { disk: [{ bytes: 9, status: "ok" }], memory: [] }],
    ["the disk reading failed", { disk: [{ bytes: null, status: "unavailable" }], memory: [] }],
  ] satisfies [string, ResourceReadings][])("do not clean when %s", async (_, readings) => {
    const { runtime, readCalls } = await fixture()
    const denial = preToolUseDeny("Blocked.")
    expect(await withDiskRelief(denial, readings, runtime)).toEqual(denial)
    expect(await readCalls()).toEqual([])
  })

  test("survive a cleanup failure", async () => {
    const { runtime } = await fixture()
    const denial = preToolUseDeny("Low disk space.")
    const broken = { ...runtime, freeBytes: () => Promise.reject(new Error("probe failed")) }
    expect(await withDiskRelief(denial, low, broken)).toEqual(denial)
  })
})
