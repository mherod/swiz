import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { lstat, lutimes, mkdir, readdir, realpath, symlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { describeDiskRelief } from "../commands/doctor/disk.ts"
import { discard, parseUsage, type SweepScope, sweepTargets, type Usage } from "./disk-sweep.ts"
import * as processUtils from "./process-utils.ts"
import { initTestGitRepo, runGit, useTempDir } from "./test-utils.ts"

// Every scope here points at a temporary folder and supplies its own list of open files.
const tmp = useTempDir("swiz-disk-sweep-")
const HOUR = 3_600_000
const KB = 1024
const IDLE: Usage = { open: [], serving: [] }

// Report each kilobyte as a megabyte, so that a fixture can pass the 50 MB minimum
// without filling the disk that this feature protects.
const spawnReal = processUtils.spawnWithTimeout
beforeAll(() => {
  spyOn(processUtils, "spawnWithTimeout").mockImplementation(async (cmd, options) => {
    const result = await spawnReal(cmd, options)
    if (!cmd[0]?.endsWith("/du")) return result
    const stdout = result.stdout.replace(/^\d+/gm, (kb) => String(Number(kb) * KB))
    return { ...result, stdout }
  })
})
afterAll(() => {
  spyOn(processUtils, "spawnWithTimeout").mockRestore()
})

/** Set the age of a whole tree, children first so that parents keep theirs. */
async function age(path: string, hours: number): Promise<void> {
  if ((await lstat(path)).isDirectory()) {
    for (const name of await readdir(path)) await age(join(path, name), hours)
  }
  const when = new Date(Date.now() - hours * HOUR)
  await lutimes(path, when, when)
}

async function write(root: string, files: Record<string, number>): Promise<void> {
  for (const [path, kb] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await Bun.write(join(root, path), "x".repeat(kb * KB))
  }
}

async function fixture(usage: (root: string) => Usage | null = () => IDLE) {
  const root = await realpath(await tmp.create())
  const temp = join(root, "temp")
  await mkdir(temp)
  const scope: SweepScope = {
    tempRoots: [temp],
    cwd: null,
    usage: async () => usage(root),
  }
  const targets = async () => {
    const found: string[] = []
    for await (const { path } of sweepTargets(scope)) found.push(path.slice(root.length + 1))
    return found
  }
  return { root, temp, scope, targets }
}

/** A checkout with an ignored build cache, plus whatever else a test adds. */
async function checkout(path: string): Promise<void> {
  await mkdir(path, { recursive: true })
  await initTestGitRepo(path)
  await Bun.write(join(path, ".gitignore"), ".next\nnode_modules\n.turbo\n")
  await write(path, { "apps/web/.next/server.js": 64, "apps/web/src/page.tsx": 64 })
  await age(join(path, "apps/web/.next"), 24)
}

describe("temp leftovers", () => {
  test("offers only the folders that tools recreate, largest first", async () => {
    const { temp, targets } = await fixture()
    await write(temp, {
      "old/report.md": 64,
      "old/dist/app.js": 64,
      "old/scripts/run.ts": 64,
      "old/node_modules/a/index.js": 96,
      "old/apps/web/.next/server.js": 200,
      "old/.turbo/config.json": 64,
      "old/.turbo/cache/one.tar": 64,
      "old/home/Library/Caches/pnpm/data": 128,
      "old/home/Library/Preferences/app.plist": 64,
    })
    await age(join(temp, "old"), 24)
    expect(await targets()).toEqual([
      "temp/old/apps/web/.next",
      "temp/old/home/Library/Caches",
      "temp/old/node_modules",
      "temp/old/.turbo/cache",
    ])
  })

  test("ignores folders too small to matter", async () => {
    const { temp, targets } = await fixture()
    await write(temp, { "old/node_modules/a.js": 1, "old/app/node_modules/b.js": 64 })
    await age(join(temp, "old"), 24)
    expect(await targets()).toEqual(["temp/old/app/node_modules"])
  })

  test("keeps everything in a leftover that changed in the last 12 hours", async () => {
    const { temp, targets } = await fixture()
    await write(temp, { "old/node_modules/a.js": 64, "old/notes.md": 1 })
    await age(join(temp, "old"), 13)
    expect(await targets()).toHaveLength(1)
    // The cache itself is still old.
    await age(join(temp, "old/notes.md"), 11)
    expect(await targets()).toEqual([])
  })

  test("judges each Node version's compile cache separately", async () => {
    const { temp, targets } = await fixture()
    const cache = join(temp, "node-compile-cache")
    await write(cache, { "v22/a": 64, "v26/a": 64 })
    await age(join(cache, "v22"), 24)
    expect(await targets()).toEqual(["temp/node-compile-cache/v22"])
  })

  test.each([
    ["an open file", { open: ["temp/old/log.txt"], serving: [] }, 0],
    ["a server", { open: [], serving: ["temp/old"] }, 0],
    ["a neighbour with a similar name", { open: ["temp/older/log.txt"], serving: [] }, 1],
  ])("checks for %s", async (_, usage, count) => {
    const { temp, targets } = await fixture((root) => ({
      open: usage.open.map((path) => join(root, path)),
      serving: usage.serving.map((path) => join(root, path)),
    }))
    await write(temp, { "old/node_modules/a.js": 64 })
    await age(join(temp, "old"), 24)
    expect(await targets()).toHaveLength(count)
  })

  test("removes nothing when open files cannot be listed", async () => {
    const { temp, scope, targets } = await fixture(() => null)
    await write(temp, { "old/node_modules/a.js": 64 })
    await age(join(temp, "old"), 24)
    expect(await targets()).toEqual([])
    scope.usage = async () => IDLE
    expect(await targets()).toHaveLength(1)
  })

  test.each([
    "checkout/.git/HEAD",
    "Pixel_9.avd/userdata",
    "disk.img",
    "Docker.raw",
    "vm.qcow2",
    "sim.sparsebundle/token",
  ])("keeps a cache that contains %s", async (file) => {
    const { temp, targets } = await fixture()
    await write(temp, { "old/node_modules/a.js": 64, [`old/node_modules/x/${file}`]: 1 })
    await write(temp, { "plain/node_modules/a.js": 64 })
    await age(temp, 24)
    expect(await targets()).toEqual(["temp/plain/node_modules"])
  })

  test("never follows a link out of the temp folder", async () => {
    const { root, temp, targets } = await fixture()
    await write(root, { "real/node_modules/a.js": 64 })
    await write(temp, { "old/.next/b.js": 64 })
    await symlink(join(root, "real"), join(temp, "linked"))
    await symlink(join(root, "real/node_modules"), join(temp, "old/node_modules"))
    await age(join(root, "real"), 24)
    await age(join(temp, "old"), 24)
    expect(await targets()).toEqual(["temp/old/.next"])
  })
})

describe("project caches", () => {
  test("covers neighbouring checkouts and leaves their other files", async () => {
    const { root, scope, targets } = await fixture()
    await checkout(join(root, "work/one"))
    await checkout(join(root, "work/two"))
    await write(root, { "work/not-a-checkout/.next/a.js": 64 })
    await write(root, { "work/one/node_modules/pkg/a.js": 64 })
    await age(join(root, "work/not-a-checkout"), 24)
    await age(join(root, "work/one/node_modules"), 24)
    scope.cwd = join(root, "work/one")
    expect((await targets()).sort()).toEqual(["work/one/apps/web/.next", "work/two/apps/web/.next"])
  })

  test("includes linked worktrees kept elsewhere", async () => {
    const { root, scope, targets } = await fixture()
    const main = join(root, "work/one")
    await checkout(main)
    await runGit(main, ["config", "user.email", "test@example.com"])
    await runGit(main, ["config", "user.name", "Test"])
    await runGit(main, ["add", ".gitignore"])
    await runGit(main, ["commit", "--no-gpg-sign", "-m", "init"])
    await runGit(main, ["worktree", "add", "-q", join(root, "elsewhere/tree")])
    await write(root, { "elsewhere/tree/.next/a.js": 64 })
    await age(join(root, "elsewhere/tree/.next"), 24)
    scope.cwd = main
    expect(await targets()).toContain("elsewhere/tree/.next")
  })

  test("keeps a cache that Git does not ignore or that holds a tracked file", async () => {
    const { root, scope, targets } = await fixture()
    for (const name of ["ignored", "visible", "forced"]) await checkout(join(root, "work", name))
    await Bun.write(join(root, "work/visible/.gitignore"), "")
    await runGit(join(root, "work/forced"), ["add", "-f", "apps/web/.next/server.js"])
    scope.cwd = join(root, "work/ignored")
    expect(await targets()).toEqual(["work/ignored/apps/web/.next"])
  })

  test("keeps every cache in a checkout that is being served", async () => {
    const { root, scope, targets } = await fixture((base) => ({
      open: [],
      serving: [join(base, "work/served")],
    }))
    await checkout(join(root, "work/served"))
    await checkout(join(root, "work/idle"))
    scope.cwd = join(root, "work/served")
    expect(await targets()).toEqual(["work/idle/apps/web/.next"])
  })

  test("come after temp leftovers, whatever their size", async () => {
    const { root, temp, scope, targets } = await fixture()
    await checkout(join(root, "work/one"))
    await write(temp, { "old/node_modules/a.js": 52 })
    await age(join(temp, "old"), 24)
    scope.cwd = join(root, "work/one")
    expect(await targets()).toEqual(["temp/old/node_modules", "work/one/apps/web/.next"])
  })

  test("are skipped for a project outside Git", async () => {
    const { root, scope, targets } = await fixture()
    await write(root, { "plain/.next/a.js": 64 })
    await age(join(root, "plain"), 24)
    scope.cwd = join(root, "plain")
    expect(await targets()).toEqual([])
  })
})

describe("removal", () => {
  test("empties the holding folder and keeps the leftover's age", async () => {
    const { root, temp, targets } = await fixture()
    await write(temp, { "old/node_modules/a.js": 64, "old/.next/b.js": 64, "old/notes.md": 1 })
    await age(join(temp, "old"), 24)
    const holding = join(root, "holding")
    const [first] = await targets()
    await discard(join(root, first!), holding)
    expect(await readdir(holding)).toEqual([])
    expect(await Bun.file(join(temp, "old/notes.md")).exists()).toBe(true)
    // The second folder is still reachable, because the first removal left no trace.
    expect(await targets()).toHaveLength(1)
  })
})

test("parseUsage tells a web server from other listeners", () => {
  const block = (pid: number, command: string, cwd: string) => [
    `p${pid}`,
    `c${command}`,
    "fcwd",
    `n${cwd}`,
    "f3",
    "n/data/open file.log",
    "f4",
    "n*:3000",
    "TST=LISTEN",
    "TQR=0",
  ]
  const lines = [
    ...block(1, "node", "/work/web"),
    ...block(2, "adb", "/work/phone"),
    ...block(3, "2.1.358", "/work/agent"),
    // This one only connects out.
    ...["p4", "cnode", "fcwd", "n/work/client", "f5", "n*:1", "TST=ESTABLISHED"],
  ]
  const usage = parseUsage(lines.join("\n"))
  expect(usage.serving).toEqual(["/work/web"])
  expect(usage.open).toContain("/work/phone")
  expect(usage.open).toContain("/data/open file.log")
})

describe("the preview", () => {
  test("lists each folder without removing it", async () => {
    const { temp, scope } = await fixture()
    await write(temp, { "old/node_modules/a.js": 64 })
    await age(join(temp, "old"), 24)
    const text = await describeDiskRelief(scope, 7 * 1024 ** 3)
    expect(text).toContain("Free now: 7.00GB")
    expect(text).toContain(join(temp, "old/node_modules"))
    expect(text).toContain("Nothing was removed.")
    expect(await Bun.file(join(temp, "old/node_modules/a.js")).exists()).toBe(true)
  })

  test("says when there is nothing to remove", async () => {
    const { scope } = await fixture()
    expect(await describeDiskRelief(scope, null)).toContain("nothing it can safely remove")
  })
})
