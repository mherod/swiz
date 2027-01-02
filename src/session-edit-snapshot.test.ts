import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, realpath, rm, symlink, truncate, unlink, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getGitClient } from "./git/client.ts"
import {
  captureEditSnapshot,
  editSnapshotStats,
  isObservedEditCall,
  MAX_CONTENT_HASH_BYTES,
  resetEditSnapshotCacheForTests,
} from "./session-edit-snapshot.ts"
import { initTestGitRepo } from "./utils/test-utils.ts"

const tempDirs: string[] = []

async function createRepo(files: Record<string, string>): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "swiz-edit-snapshot-")))
  tempDirs.push(dir)
  await initTestGitRepo(dir)
  for (const [name, content] of Object.entries(files)) await Bun.write(join(dir, name), content)
  return dir
}

function sha256(content: string): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex")
}

describe("shell checks and edit observations (#1080)", () => {
  test.each([
    "git status --short | wc -l",
    "pwd && git diff --stat",
    "biome check own.ts",
    'biome lint "src/some file.ts"',
    "bunx --bun --no-install biome check src/a.ts src/b.ts",
    "eslint --max-warnings=0 src/a.ts && git status --short",
    "tsc --noEmit --incremental false",
  ])("does not attribute changes around %s", (command) => {
    expect(isObservedEditCall({ tool_name: "Bash", tool_input: { command } })).toBe(false)
  })

  test.each([
    "git status | wc -l > count.txt",
    "biome check --write own.ts",
    'biome check --wr"ite" own.ts',
    "biome check --reporter-file=report.txt own.ts",
    "biome check $FLAGS own.ts",
    "biome check *",
    "biome check $(bun generate.ts)",
    "biome check own.ts; bun generate.ts",
    "bunx --bun --no-install biome check --fix own.ts",
    "bunx biome check own.ts",
    "bun run lint",
    "eslint --cache src/a.ts",
    "eslint --fix src/a.ts",
    "tsc --noEmit --incremental",
    "tsc --noEmit",
  ])("still observes possible writes from %s", (cmd) => {
    expect(isObservedEditCall({ tool_name: "exec_command", tool_input: { cmd } })).toBe(true)
  })
})

describe("captureEditSnapshot", () => {
  beforeEach(resetEditSnapshotCacheForTests)

  afterAll(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
  })

  test("fingerprints every worktree file by mode and content", async () => {
    const dir = await createRepo({ "a.txt": "alpha", "nested/b.txt": "beta" })
    const snapshot = await captureEditSnapshot(dir)

    expect(Object.keys(snapshot).sort()).toEqual([join(dir, "a.txt"), join(dir, "nested/b.txt")])
    expect(snapshot[join(dir, "a.txt")]).toEndWith(`:${sha256("alpha")}`)
    expect(snapshot[join(dir, "nested/b.txt")]).toEndWith(`:${sha256("beta")}`)
    expect(editSnapshotStats()).toEqual({ hashed: 2, reused: 0 })
  })

  test("an unchanged worktree is answered from memory, with identical fingerprints", async () => {
    const dir = await createRepo({ "a.txt": "alpha", "b.txt": "beta", "c.txt": "gamma" })
    const first = await captureEditSnapshot(dir)
    const second = await captureEditSnapshot(dir)

    expect(second).toEqual(first)
    // Control: the first pass really hashed, so "reused" below is not vacuous.
    expect(editSnapshotStats()).toEqual({ hashed: 3, reused: 3 })
  })

  test("an explicit target snapshot leaves unrelated worktree files unread", async () => {
    const dir = await createRepo({ "target.ts": "selected", "unrelated.txt": "untouched" })
    const snapshot = await captureEditSnapshot(dir, ["target.ts", "new.ts"], { targetsOnly: true })
    expect(Object.keys(snapshot).sort()).toEqual([join(dir, "new.ts"), join(dir, "target.ts")])
    expect(snapshot[join(dir, "new.ts")]).toBeNull()
    expect(snapshot[join(dir, "target.ts")]).toEndWith(`:${sha256("selected")}`)
    expect(editSnapshotStats()).toEqual({ hashed: 1, reused: 0 })
  })

  test("a cancelled dispatch stops capture without hashing files", async () => {
    const dir = await createRepo({ "target.ts": "selected" })
    const controller = new AbortController()
    controller.abort(new Error("dispatch stopped"))
    await expect(captureEditSnapshot(dir, [], { signal: controller.signal })).rejects.toThrow(
      "dispatch stopped"
    )
    expect(editSnapshotStats()).toEqual({ hashed: 0, reused: 0 })
  })

  test("preserves every file across concurrent snapshot batches", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 529 }, (_, index) => [`file-${index}.txt`, `content-${index}`])
    )
    const dir = await createRepo(files)
    const first = await captureEditSnapshot(dir)
    expect(Object.keys(first)).toHaveLength(529)
    const second = await captureEditSnapshot(dir)
    expect(second).toEqual(first)
    expect(editSnapshotStats()).toEqual({ hashed: 529, reused: 529 })
  })

  test("re-reads only the file whose content changed", async () => {
    const dir = await createRepo({ "a.txt": "alpha", "b.txt": "beta" })
    const before = await captureEditSnapshot(dir)
    await Bun.write(join(dir, "a.txt"), "alpha, edited")
    const after = await captureEditSnapshot(dir)

    expect(after[join(dir, "a.txt")]).toEndWith(`:${sha256("alpha, edited")}`)
    expect(after[join(dir, "a.txt")]).not.toBe(before[join(dir, "a.txt")])
    expect(after[join(dir, "b.txt")]).toBe(before[join(dir, "b.txt")])
    expect(editSnapshotStats()).toEqual({ hashed: 3, reused: 1 })
  })

  test("detects a same-size rewrite through the modification time", async () => {
    const dir = await createRepo({ "a.txt": "alpha" })
    const before = await captureEditSnapshot(dir)
    await Bun.write(join(dir, "a.txt"), "omega")
    const later = new Date(Date.now() + 60_000)
    await utimes(join(dir, "a.txt"), later, later)
    const after = await captureEditSnapshot(dir)

    expect(after[join(dir, "a.txt")]).toEndWith(`:${sha256("omega")}`)
    expect(after[join(dir, "a.txt")]).not.toBe(before[join(dir, "a.txt")])
  })

  test("records a tracked file deleted from the worktree as absent", async () => {
    const dir = await createRepo({ "a.txt": "alpha", "gone.txt": "soon removed" })
    await getGitClient().run(["add", "--", "gone.txt"], { cwd: dir })
    await captureEditSnapshot(dir)
    await unlink(join(dir, "gone.txt"))
    const after = await captureEditSnapshot(dir)

    expect(after[join(dir, "gone.txt")]).toBeNull()
    expect(after[join(dir, "a.txt")]).toEndWith(`:${sha256("alpha")}`)
  })

  test("leaves out a link that resolves outside the worktree", async () => {
    const outside = await createRepo({ "secret.txt": "elsewhere" })
    const dir = await createRepo({ "a.txt": "alpha" })
    await symlink(join(outside, "secret.txt"), join(dir, "link.txt"))
    const snapshot = await captureEditSnapshot(dir)

    expect(Object.keys(snapshot)).toEqual([join(dir, "a.txt")])
  })

  test("resolves an aliased root and missing descendants without losing containment", async () => {
    const dir = await createRepo({ "a.txt": "alpha" })
    const outside = await createRepo({ "secret.txt": "elsewhere" })
    const alias = join(outside, "alias")
    await symlink(dir, alias)
    const snapshot = await captureEditSnapshot(alias, [
      "missing/nested.txt",
      join(outside, "missing.txt"),
    ])

    expect(Object.keys(snapshot).sort()).toEqual([
      join(dir, "a.txt"),
      join(dir, "missing/nested.txt"),
    ])
    expect(snapshot[join(dir, "missing/nested.txt")]).toBeNull()
    expect(snapshot[join(dir, "a.txt")]).toEndWith(`:${sha256("alpha")}`)
  })

  test("fingerprints files over 64 MiB by stat metadata without aborting observation", async () => {
    const dir = await createRepo({ "a.txt": "alpha", "video.mp4": "" })
    const bigPath = join(dir, "video.mp4")
    await truncate(bigPath, MAX_CONTENT_HASH_BYTES + 1024)

    const first = await captureEditSnapshot(dir)
    const second = await captureEditSnapshot(dir)

    expect(first[join(dir, "a.txt")]).toEndWith(`:${sha256("alpha")}`)
    expect(first[bigPath]).toContain(`:stat:${MAX_CONTENT_HASH_BYTES + 1024}:`)
    expect(second).toEqual(first)
    expect(editSnapshotStats()).toEqual({ hashed: 2, reused: 2 })

    await truncate(bigPath, MAX_CONTENT_HASH_BYTES + 2048)
    const afterResize = await captureEditSnapshot(dir)
    expect(afterResize[bigPath]).not.toBe(first[bigPath])
    expect(afterResize[bigPath]).toContain(`:stat:${MAX_CONTENT_HASH_BYTES + 2048}:`)
  })
})
