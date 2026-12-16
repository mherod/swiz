import { expect, test } from "bun:test"
import { mkdir, realpath, symlink } from "node:fs/promises"
import { join } from "node:path"
import { getGitClient, withGitClient } from "../git/client.ts"
import { gitAt } from "./git-worktree-state.ts"
import { useTempDir } from "./test-utils.ts"
import { worktreeReliefTargets } from "./worktree-disk-relief.ts"

const temp = useTempDir("swiz-relief-")
// Exercise real repositories independently of the production fallback deadline.
const fixtureBudget = 10_000

async function repo() {
  const root = await realpath(await temp.create())
  const primary = join(root, "primary checkout")
  await gitAt(root, "init", "-q", primary)
  const patterns = ".next/\n.turbo/\ndist/\nbuild/\ntarget/\ncoverage/\n"
  await Bun.write(join(primary, ".gitignore"), patterns)
  return { root, primary }
}

test("prioritizes ignored artifacts in a sibling Codex worktree without changing them", async () => {
  const { root, primary } = await repo()
  await gitAt(primary, "add", ".gitignore")
  await gitAt(
    primary,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--no-gpg-sign",
    "-qm",
    "ignore outputs"
  )
  const sibling = join(root, ".codex", "worktrees", "test", "repo")
  await gitAt(primary, "worktree", "add", "--detach", sibling)
  const cache = join(sibling, "apps", "web", ".next")
  const rootCache = join(sibling, ".turbo")
  const logs = join(sibling, "apps", "admin", ".turbo")
  const output = join(primary, "packages", "ui", "dist")
  await Bun.write(join(cache, "example"), "keep")
  for (const dir of [rootCache, logs, output]) await mkdir(dir, { recursive: true })
  const targets = await worktreeReliefTargets(join(primary, "packages"), fixtureBudget)
  expect(targets).toEqual([rootCache, output, cache, logs])
  expect(await Bun.file(join(cache, "example")).text()).toBe("keep")
}, 20_000)

test("excludes tracked files, unignored outputs, symlinks and non-directory entries", async () => {
  const { primary } = await repo()
  await Bun.write(join(primary, "build", "source", "index.ts"), "keep")
  await gitAt(primary, "add", "-f", "build/source/index.ts")
  await mkdir(join(primary, ".build"))
  await Bun.write(join(primary, "target"), "regular file")
  await mkdir(join(primary, "elsewhere", "app", ".next"), { recursive: true })
  await symlink("elsewhere", join(primary, "apps"), "dir")
  await symlink("elsewhere", join(primary, "dist"), "dir")
  await mkdir(join(primary, ".turbo", ".git"), { recursive: true })
  await mkdir(join(primary, "coverage"))
  expect(await worktreeReliefTargets(primary, fixtureBudget)).toEqual([join(primary, "coverage")])
}, 20_000)

test("returns at most four targets from a large workspace", async () => {
  const { primary } = await repo()
  for (let i = 0; i < 12; i++) {
    await mkdir(join(primary, "packages", `lib-${i}`, "dist"), { recursive: true })
  }
  expect(await worktreeReliefTargets(primary, fixtureBudget)).toHaveLength(4)
}, 20_000)

test("a non-repository or stalled worktree listing offers no targets", async () => {
  const cwd = await temp.create()
  expect(await worktreeReliefTargets(cwd)).toEqual([])
  const client = getGitClient()
  const result = await withGitClient(
    { run: () => new Promise(() => {}), runSync: client.runSync.bind(client) },
    () => worktreeReliefTargets(cwd)
  )
  expect(result).toEqual([])
}, 2500)
