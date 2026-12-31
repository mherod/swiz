import { describe, expect, test } from "bun:test"
import { chmod, mkdir, readdir, realpath, symlink, utimes } from "node:fs/promises"
import { join } from "node:path"
import { liveHome, RELIEF_GOAL_BYTES, type RunRuntime, relieveDisk } from "./disk-relief-run.ts"
import { MIN_FREE_DISK_BYTES } from "./disk-space.ts"
import { spawnWithTimeout } from "./process-utils.ts"
import { useTempDir } from "./test-utils.ts"

// Every test uses a stand-in Mole and leftovers inside a temporary home. Nothing here
// can reach the installed one or the real temp folders.
const tmp = useTempDir("swiz-disk-relief-run-")
const LOW = MIN_FREE_DISK_BYTES - 1
const SOURCES = {
  "user.sh": "${MOLE_SKIP_TRASH_CLEANUP:-0}",
  "apps.sh": "${MOLE_CLAUDE_VM_ORPHAN_AGE_DAYS:-7}",
  "dev.sh": 'STATUS="explicit-invalid"',
}

interface Fixture {
  banner?: string
  sources?: Partial<typeof SOURCES>
  /** Folders to leave in the temp root, each with one removable cache. */
  leftovers?: string[]
  /** Successive free space readings. The last one repeats. */
  free?: (number | null)[]
}

async function addLeftover(temp: string, name: string): Promise<void> {
  const cache = join(temp, name, "node_modules")
  await mkdir(cache, { recursive: true })
  // Real blocks, because the sweep measures what a removal would give back.
  await Bun.write(join(cache, "data"), Buffer.alloc(51 * 1024 ** 2, 1))
  await Bun.write(join(temp, name, "notes.md"), "keep")
  const old = new Date(Date.now() - 86_400_000)
  for (const path of ["node_modules/data", "node_modules", "notes.md", ""]) {
    await utimes(join(temp, name, path), old, old)
  }
}

async function fixture(options: Fixture = {}) {
  const { banner = "Mole version 1.56.1", sources = SOURCES, leftovers = [] } = options
  const home = await realpath(await tmp.create())
  const root = join(home, "Cellar/mole/libexec")
  await mkdir(join(root, "lib/clean"), { recursive: true })
  for (const [name, text] of Object.entries(sources)) {
    await Bun.write(join(root, "lib/clean", name), text)
  }
  const calls = join(home, "calls")
  const script = join(root, "mole")
  await Bun.write(
    script,
    [
      "#!/bin/bash",
      `if [ "$1" = "--version" ]; then printf '\\n%s\\n' "${banner}"; exit 0; fi`,
      `echo "$*|$MOLE_SKIP_TRASH_CLEANUP|$DEVELOPER_DIR|$MOLE_CLAUDE_VM_ORPHAN_AGE_DAYS|\${MOLE_DRY_RUN-unset}|$PWD" >> "${calls}"`,
    ].join("\n")
  )
  await chmod(script, 0o755)
  const mo = join(home, "mo")
  await symlink(script, mo)

  const temp = join(home, "temp")
  await mkdir(temp)
  for (const name of leftovers) await addLeftover(temp, name)
  const free = [...(options.free ?? [LOW])]
  const log: string[] = []
  const runtime: RunRuntime = {
    home,
    molePaths: [join(home, "missing"), mo],
    freeBytes: async () => (free.length > 1 ? free.shift()! : free[0]!),
    scope: {
      tempRoots: [temp],
      cwd: null,
      usage: async () => ({ open: [], serving: [], vitest: false }),
    },
    log: (line) => log.push(line),
  }
  const readCalls = async () =>
    (await Bun.file(calls).exists()) ? (await Bun.file(calls).text()).trim().split("\n") : []
  const remaining = async () => {
    const kept: string[] = []
    for (const name of await readdir(temp)) {
      if ((await readdir(join(temp, name))).includes("node_modules")) kept.push(name)
    }
    return kept
  }
  return { home, temp, runtime, log, readCalls, remaining }
}

describe("a relief run", () => {
  test("removes leftovers first and skips Mole once there is enough space", async () => {
    const { home, temp, runtime, log, readCalls, remaining } = await fixture({
      leftovers: ["one"],
      free: [LOW, RELIEF_GOAL_BYTES],
    })
    await relieveDisk(runtime)
    expect(await remaining()).toEqual([])
    expect(await Bun.file(join(temp, "one/notes.md")).text()).toBe("keep")
    expect(await readdir(join(home, ".swiz/disk-relief-discard"))).toEqual([])
    expect(log[0]).toMatch(/^Removed 51\.\dMB from .*one\/node_modules$/)
    expect(log.at(-1)).toBe("Finished with 10.00GB free.")
    expect(await readCalls()).toEqual([])
  })

  test("stops at the goal instead of removing everything", async () => {
    const { runtime, remaining } = await fixture({
      leftovers: ["one", "two"],
      free: [LOW, RELIEF_GOAL_BYTES],
    })
    await relieveDisk(runtime)
    expect(await remaining()).toHaveLength(1)
  })

  test("runs Mole when the leftovers were not enough", async () => {
    const { runtime, readCalls, remaining } = await fixture({ leftovers: ["one", "two"] })
    await relieveDisk(runtime)
    expect(await remaining()).toEqual([])
    expect(await readCalls()).toHaveLength(1)
  })

  test("still runs Mole when the sweep fails", async () => {
    const { runtime, log, readCalls } = await fixture({ leftovers: ["one"] })
    runtime.scope.usage = () => Promise.reject(new Error("probe failed"))
    await relieveDisk(runtime)
    expect(log[0]).toContain("The sweep stopped early: Error: probe failed")
    expect(await readCalls()).toHaveLength(1)
  })

  test("finishes a removal that was interrupted", async () => {
    const { home, runtime } = await fixture()
    const abandoned = join(home, ".swiz/disk-relief-discard/abandoned")
    await Bun.write(join(abandoned, "data"), "x")
    // A plain removal fails on this, and every later run would fail with it.
    await chmod(abandoned, 0o555)
    await relieveDisk(runtime)
    expect(await Bun.file(join(abandoned, "data")).exists()).toBe(false)
  })

  test("still sweeps when an earlier removal cannot be finished", async () => {
    const { home, runtime, log, remaining } = await fixture({ leftovers: ["one"] })
    const swiz = join(home, ".swiz")
    await Bun.write(join(swiz, "disk-relief-discard/abandoned/data"), "x")
    // The holding folder empties but cannot itself be removed.
    await chmod(swiz, 0o555)
    await relieveDisk(runtime)
    await chmod(swiz, 0o755)
    expect(log[0]).toContain("Could not finish an earlier removal")
    expect(await remaining()).toEqual([])
  })

  test.each([
    ["enough", RELIEF_GOAL_BYTES],
    ["unreadable", null],
  ])("removes nothing when free space is %s", async (_, free) => {
    const { runtime, readCalls, remaining } = await fixture({ leftovers: ["one"], free: [free] })
    await relieveDisk(runtime)
    expect(await remaining()).toEqual(["one"])
    expect(await readCalls()).toEqual([])
  })

  test("never starts on its own under test", async () => {
    expect(process.env.NODE_ENV).toBe("test")
    expect(await liveHome()).toBeNull()
  })

  // This only asks where home is. It never starts a run.
  test.if(process.platform === "darwin")("never starts with a redirected home", async () => {
    const shell = await spawnWithTimeout(["/bin/sh", "-c", 'eval "echo ~$(id -un)"'])
    const real = shell.stdout.trim()
    const module = JSON.stringify(join(import.meta.dir, "disk-relief-run.ts"))
    const ask = async (home: string) => {
      const script = `import { liveHome } from ${module}; console.log(await liveHome())`
      const result = await spawnWithTimeout([process.execPath, "-e", script], {
        env: { PATH: process.env.PATH, HOME: home },
      })
      return result.stdout.trim()
    }
    expect(await ask(real)).toBe(real)
    expect(await ask(await tmp.create())).toBe("null")
  })
})

describe("Mole", () => {
  test("runs a real clean with every safeguard set", async () => {
    const { home, runtime, readCalls } = await fixture()
    const previous = process.env.MOLE_DRY_RUN
    process.env.MOLE_DRY_RUN = "1"
    try {
      await relieveDisk(runtime)
    } finally {
      if (previous === undefined) delete process.env.MOLE_DRY_RUN
      else process.env.MOLE_DRY_RUN = previous
    }
    const calls = await readCalls()
    expect(calls).toHaveLength(1)
    const [args, trash, developerDir, vmAge, dryRun, cwd] = calls[0]!.split("|")
    expect({ args, trash, developerDir, vmAge, dryRun, cwd }).toEqual({
      args: "clean",
      trash: "1",
      developerDir: "/var/empty",
      vmAge: "36500",
      dryRun: "unset",
      cwd: home,
    })
  })

  test.each([
    ["another tool named mo", { banner: "mo 3.0.5 (Mustache templates in bash)" }],
    ["a Mole that cannot skip Trash", { sources: { ...SOURCES, "user.sh": "clean_trash" } }],
    ["a Mole that cannot keep simulators", { sources: { ...SOURCES, "dev.sh": "simctl" } }],
    ["a Mole that cannot keep Claude VMs", { sources: { ...SOURCES, "apps.sh": "rm" } }],
    ["a mo without Mole's source tree", { sources: {} }],
  ] satisfies [string, Fixture][])("never cleans with %s", async (_, options) => {
    const { runtime, log, readCalls } = await fixture(options)
    await relieveDisk(runtime)
    expect(await readCalls()).toEqual([])
    expect(log[0]).toContain("No supported Mole install was found")
  })
})
