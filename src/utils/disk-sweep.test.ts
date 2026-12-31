import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { chmod, lstat, lutimes, mkdir, readdir, realpath, symlink, utimes } from "node:fs/promises"
import { dirname, join } from "node:path"
import { describeDiskRelief } from "../commands/doctor/disk.ts"
import { discard, parseUsage, type SweepScope, sweepTargets, type Usage } from "./disk-sweep.ts"
import * as processUtils from "./process-utils.ts"
import { initTestGitRepo, runGit, useTempDir } from "./test-utils.ts"

// Every scope here points at a temporary folder and supplies its own list of open files.
const tmp = useTempDir("swiz-disk-sweep-")
const HOUR = 3_600_000
const KB = 1024
const IDLE: Usage = { open: [], serving: [], vitest: false }

/** Nothing can backdate the time a file arrived, so this drops that one check. */
let ignoreArrival = false

// Report each kilobyte as a megabyte, so that a fixture can pass the 50 MB minimum
// without filling the disk that this feature protects.
const spawnReal = processUtils.spawnWithTimeout
beforeAll(() => {
  spyOn(processUtils, "spawnWithTimeout").mockImplementation(async (cmd, options) => {
    const arrival = cmd.indexOf("-cmin")
    const skip = ignoreArrival && arrival > 0
    const result = await spawnReal(skip ? cmd.toSpliced(arrival - 1, 3) : cmd, options)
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

describe("whole temp leftovers", () => {
  beforeAll(() => {
    ignoreArrival = true
  })
  afterAll(() => {
    ignoreArrival = false
  })

  /** One old leftover that holds a cache and a file nobody could recreate. */
  async function old(usage?: (root: string) => Usage | null) {
    const result = await fixture(usage)
    await write(result.temp, { "old/model.blend": 64, "old/node_modules/a.js": 64 })
    await age(result.temp, 7)
    return result
  }

  test("go after six hours, loose files included, each listed once", async () => {
    const { temp, targets } = await old()
    await write(temp, { "dump.log": 200, "small.log": 1 })
    await age(temp, 7)
    expect(await targets()).toEqual(["temp/dump.log", "temp/old"])
    await age(temp, 5)
    expect(await targets()).toEqual([])
  })

  test("come before project caches, whatever their size", async () => {
    const { root, scope, targets } = await old()
    await checkout(join(root, "work/one"))
    await write(root, { "work/one/apps/web/.next/big.js": 900 })
    await age(join(root, "work/one/apps/web/.next"), 24)
    scope.cwd = join(root, "work/one")
    expect(await targets()).toEqual(["temp/old", "work/one/apps/web/.next"])
  })

  test.each([
    "checkout/.git/HEAD",
    "mirror.git/HEAD",
    "Pixel_9.avd/userdata",
    "disk.img",
    "colima/diffdisk",
  ])("lose only their caches when they hold %s", async (file) => {
    const { temp, targets } = await old()
    await write(temp, { [`old/${file}`]: 1 })
    await age(temp, 7)
    expect(await targets()).toEqual(["temp/old/node_modules"])
  })

  test("stay whole after a recent read", async () => {
    const { temp, targets } = await old()
    const file = join(temp, "old/model.blend")
    await utimes(file, new Date(), (await lstat(file)).mtime)
    // Only the cache can go, because it needs no protection from this.
    expect(await targets()).toEqual(["temp/old/node_modules"])
  })

  test("stay whole when they arrived recently with old dates", async () => {
    const { targets } = await old()
    ignoreArrival = false
    const kept = await targets()
    ignoreArrival = true
    expect(kept).toEqual(["temp/old/node_modules"])
    expect(await targets()).toEqual(["temp/old"])
  })

  test("stay whole when they hold a pipe", async () => {
    const { temp, targets } = await old()
    await spawnReal(["mkfifo", join(temp, "old/control")])
    await age(join(temp, "old"), 7)
    expect(await targets()).toEqual(["temp/old/node_modules"])
  })

  test.each([
    [
      "one of their files is open",
      (root: string) => ({ ...IDLE, open: [join(root, "temp/old/x")] }),
    ],
    ["open files cannot be listed", () => null],
  ])("stay when %s", async (_, usage) => {
    const { targets } = await old(usage)
    expect(await targets()).toEqual([])
  })

  test("never include a folder that macOS manages", async () => {
    const { temp, targets } = await old()
    await write(temp, { "com.apple.CloudDocs/upload": 200, "TemporaryItems/part": 200 })
    await age(temp, 7)
    expect(await targets()).toEqual(["temp/old"])
  })

  test("are judged one Claude session at a time", async () => {
    const { temp, targets } = await fixture()
    await write(temp, {
      "claude-501/s/old/scratchpad/model.glb": 200,
      "claude-501/s/live/scratchpad/model.glb": 200,
    })
    await age(temp, 7)
    await write(temp, { "claude-501/s/live/scratchpad/notes.md": 1 })
    expect(await targets()).toEqual(["temp/claude-501/s/old"])
  })

  test("never follow a link out of the temp folder", async () => {
    const { root, temp, targets } = await old()
    await write(root, { "real/video.mov": 200 })
    await symlink(join(root, "real"), join(temp, "folder"))
    await symlink(join(root, "real/video.mov"), join(temp, "file"))
    await age(join(root, "real"), 7)
    expect(await targets()).toEqual(["temp/old"])
  })
})

describe("caches in temp leftovers that stay", () => {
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

  test("keeps everything in a leftover that changed in the last six hours", async () => {
    const { temp, targets } = await fixture()
    await write(temp, { "old/node_modules/a.js": 64, "old/notes.md": 1 })
    await age(join(temp, "old"), 7)
    expect(await targets()).toHaveLength(1)
    // The cache itself is still old.
    await age(join(temp, "old/notes.md"), 5)
    expect(await targets()).toEqual([])
  })

  test("judges each Claude session separately", async () => {
    const { temp, targets } = await fixture()
    const sessions = join(temp, "claude-501")
    await write(sessions, {
      "s/old/scratchpad/copy/apps/web/.next/server.js": 96,
      "s/old/scratchpad/copy/model.glb": 200,
      "s/live/scratchpad/node_modules/a.js": 64,
      "-Users-me-app/older/scratchpad/node_modules/b.js": 64,
    })
    await age(sessions, 24)
    await write(sessions, { "s/live/scratchpad/notes.md": 1 })
    expect(await targets()).toEqual([
      "temp/claude-501/s/old/scratchpad/copy/apps/web/.next",
      "temp/claude-501/-Users-me-app/older/scratchpad/node_modules",
    ])
  })

  test.each([
    ["an open file", { open: ["temp/old/log.txt"], serving: [] }, 0],
    ["a server", { open: [], serving: ["temp/old"] }, 0],
    ["a neighbour with a similar name", { open: ["temp/older/log.txt"], serving: [] }, 1],
  ])("checks for %s", async (_, usage, count) => {
    const { temp, targets } = await fixture((root) => ({
      open: usage.open.map((path) => join(root, path)),
      serving: usage.serving.map((path) => join(root, path)),
      vitest: false,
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

  test("wait longer than temp leftovers", async () => {
    const { root, scope, targets } = await fixture()
    await checkout(join(root, "work/one"))
    scope.cwd = join(root, "work/one")
    await age(join(root, "work/one/apps/web/.next"), 11)
    expect(await targets()).toEqual([])
    await age(join(root, "work/one/apps/web/.next"), 13)
    expect(await targets()).toEqual(["work/one/apps/web/.next"])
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
      ...IDLE,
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

describe("caches in daily use", () => {
  /** Everything here was just written, except one idle build. */
  async function busy(usage?: (root: string) => Usage | null) {
    const result = await fixture(usage)
    const project = join(result.root, "work/one")
    await checkout(project)
    await write(project, { "node_modules/.vitest-cache/entry": 200, ".turbo/cache/a.tar": 200 })
    await write(result.temp, { "node-compile-cache/v26/entry": 300 })
    result.scope.cwd = project
    return result
  }
  const IDLE_BUILD = "work/one/apps/web/.next"
  const NODE = "temp/node-compile-cache/v26"
  const VITEST = "work/one/node_modules/.vitest-cache"

  test("come after every idle folder, and other busy caches stay", async () => {
    const { targets } = await busy()
    expect(await targets()).toEqual([IDLE_BUILD, NODE, VITEST])
  })

  test("are offered once, among the idle folders, when nothing has used them", async () => {
    const { root, temp, targets } = await busy()
    await age(join(temp, "node-compile-cache/v26"), 24)
    await age(join(root, VITEST), 24)
    expect(await targets()).toEqual([NODE, VITEST, IDLE_BUILD])
  })

  test("keep Vitest's during a test run", async () => {
    const { targets } = await busy(() => ({ ...IDLE, vitest: true }))
    expect(await targets()).toEqual([IDLE_BUILD, NODE])
  })

  test("do not depend on a web server in the project", async () => {
    const { targets } = await busy((root) => ({ ...IDLE, serving: [join(root, "work/one")] }))
    expect(await targets()).toEqual([NODE, VITEST])
  })

  test("stay while a process has one open", async () => {
    const { targets } = await busy((root) => ({ ...IDLE, open: [join(root, NODE, "entry")] }))
    expect(await targets()).toEqual([IDLE_BUILD, VITEST])
  })

  test("stay when open files cannot be listed", async () => {
    const { targets } = await busy(() => null)
    expect(await targets()).toEqual([])
  })

  test("stay when Git does not ignore them", async () => {
    const { root, targets } = await busy()
    await Bun.write(join(root, "work/one/.gitignore"), ".next\n.turbo\n")
    expect(await targets()).toEqual([IDLE_BUILD, NODE])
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

  test("handles loose files and write-protected folders", async () => {
    const { root, temp } = await fixture()
    await write(temp, { "dump.log": 1, "go/pkg/mod/a.go": 1 })
    await chmod(join(temp, "go/pkg/mod"), 0o555)
    const holding = join(root, "holding")
    for (const name of ["dump.log", "go"]) await discard(join(temp, name), holding)
    expect(await readdir(temp)).toEqual([])
    expect(await readdir(holding)).toEqual([])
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
    expect(text).toContain("run: swiz doctor disk --fix")
    expect(text).toContain("--fix also runs `mo clean`")
    // The cleanup would stop at once, so do not suggest it.
    expect(await describeDiskRelief(scope, 10 * 1024 ** 3)).not.toContain("--fix")
    expect(await Bun.file(join(temp, "old/node_modules/a.js")).exists()).toBe(true)
  })

  test("says when there is nothing to remove", async () => {
    const { scope } = await fixture()
    const text = await describeDiskRelief(scope, null)
    expect(text).toContain("no old temp files or caches to remove")
    expect(text).not.toContain("--fix")
  })

  test("says that an empty list can still lead to a Mole clean", async () => {
    const { scope } = await fixture()
    const text = await describeDiskRelief(scope, 7 * 1024 ** 3)
    expect(text).toContain("no old temp files or caches to remove")
    expect(text).toContain("--fix also runs `mo clean`")
    expect(text).not.toContain("To remove them now")
  })
})
