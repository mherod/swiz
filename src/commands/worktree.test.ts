import { describe, expect, test } from "bun:test"
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { evaluatePretooluseTrunkModeWorktreeCreation } from "../../hooks/pretooluse-trunk-mode-worktree-creation.ts"
import { getGitClient } from "../git/client.ts"
import { useTempDir } from "../utils/test-utils.ts"
import { runWorktree } from "./worktree.ts"

const temp = useTempDir("swiz-worktree-")

async function git(cwd: string, ...args: string[]) {
  const result = await getGitClient().run(args, { cwd })
  if (result.exitCode !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}

async function fixture(branch = "main", detached = false) {
  const root = await realpath(await temp.create())
  const primary = join(root, "primary checkout")
  const source = join(root, "linked checkout")
  await git(root, "init", "-b", branch, primary)
  await git(primary, "config", "user.name", "Test")
  await git(primary, "config", "user.email", "test@example.com")
  await Bun.write(join(primary, ".gitignore"), ".swiz/\n")
  await git(primary, "add", ".gitignore")
  await git(primary, "commit", "-m", "base")
  const base = await git(primary, "rev-parse", "HEAD")
  const config = join(primary, ".swiz/config.json")
  await Bun.write(config, JSON.stringify({ allowWorktrees: true }))
  const options = detached ? ["--detach"] : ["-b", "topic"]
  await git(primary, "worktree", "add", ...options, source, "HEAD")
  await Bun.write(config, JSON.stringify({ defaultBranch: branch }))
  await Bun.write(join(source, "change.txt"), "linked work\n")
  await git(source, "add", "change.txt")
  await git(source, "commit", "-m", "linked change")
  const head = await git(source, "rev-parse", "HEAD")
  return { primary, source, base, head, root, config }
}

describe("swiz worktree", () => {
  test.each([
    false,
    true,
  ])("previews and fast-forwards without deleting the source (detached %p)", async (detached) => {
    const { primary, source, base, head } = await fixture("trunk", detached)
    const list = await runWorktree(["list"], source)
    expect(list).toContain(`primary  '${primary}'  trunk`)
    expect(list).toContain(`linked  '${source}'  ${detached ? "detached" : "topic"}`)
    const preview = await runWorktree(["mainline", "../linked checkout"], primary)
    expect(preview).toContain("linked change")
    expect(preview).toContain("1 ahead, 0 behind trunk")
    expect(preview).toContain("--apply")
    expect(await git(primary, "rev-parse", "HEAD")).toBe(base)
    const applied = await runWorktree(["mainline", ".", "--apply"], source)
    expect(applied).toContain(`Fast-forwarded trunk to ${head}`)
    expect(await git(primary, "rev-parse", "HEAD")).toBe(head)
    expect(await Bun.file(join(primary, "change.txt")).text()).toBe("linked work\n")
    expect(await git(source, "rev-parse", "HEAD")).toBe(head)
    expect(await git(source, "status", "--porcelain")).toBe("")
    expect(await runWorktree(["mainline", source, "--apply"], primary)).toContain("already")
  })

  test("leaves dirty, staged and untracked changes in place", async () => {
    const { primary, source, base } = await fixture()
    const apply = () => runWorktree(["mainline", source, "--apply"], primary)
    await Bun.write(join(source, "change.txt"), "unsaved edit")
    await expect(apply()).rejects.toThrow(`uncommitted changes in ${source}`)
    await Bun.write(join(primary, "peer.txt"), "peer work")
    await expect(apply()).rejects.toThrow(`uncommitted changes in ${primary}`)
    await git(primary, "add", "peer.txt")
    await expect(apply()).rejects.toThrow(`uncommitted changes in ${primary}`)
    expect(await git(primary, "diff", "--cached", "--name-only")).toBe("peer.txt")
    expect(await git(primary, "rev-parse", "HEAD")).toBe(base)
    expect(await Bun.file(join(source, "change.txt")).text()).toBe("unsaved edit")
  })

  test("reports diverged histories without starting a merge", async () => {
    const { primary, source } = await fixture()
    await git(primary, "commit", "--allow-empty", "-m", "independent")
    const before = await git(primary, "rev-parse", "HEAD")
    const preview = await runWorktree(["mainline", source], primary)
    expect(preview).toContain("1 ahead, 1 behind")
    expect(preview).not.toContain("--apply")
    await expect(runWorktree(["mainline", source, "--apply"], primary)).rejects.toThrow("diverged")
    expect(await git(primary, "rev-parse", "HEAD")).toBe(before)
    expect(await git(primary, "status", "--porcelain")).toBe("")
  })

  test("does not overwrite an ignored local file", async () => {
    const { primary, source, base } = await fixture()
    await Bun.write(join(primary, ".git/info/exclude"), "change.txt\n")
    const local = join(primary, "change.txt")
    await Bun.write(local, "local data")
    expect(await git(primary, "status", "--porcelain")).toBe("")
    await expect(runWorktree(["mainline", source, "--apply"], primary)).rejects.toThrow()
    expect(await git(primary, "rev-parse", "HEAD")).toBe(base)
    expect(await Bun.file(local).text()).toBe("local data")
  })

  test("refuses integration during a Git operation even with a clean index", async () => {
    const { primary, source, base } = await fixture()
    await git(primary, "bisect", "start")
    expect(await git(primary, "status", "--porcelain")).toBe("")
    await expect(runWorktree(["mainline", source, "--apply"], primary)).rejects.toThrow(
      "Git operation in progress"
    )
    expect(await git(primary, "rev-parse", "HEAD")).toBe(base)
  })

  for (const policy of [{ strictNoDirectMain: true }, { collaborationMode: "team" }]) {
    test(`respects primary checkout policy ${JSON.stringify(policy)}`, async () => {
      const { primary, source, config, base } = await fixture()
      await Bun.write(config, JSON.stringify({ defaultBranch: "main", ...policy }))
      const preview = await runWorktree(["mainline", "."], source)
      expect(preview).toContain("linked change")
      expect(preview).toContain("pull request")
      expect(preview).not.toContain("--apply")
      await expect(runWorktree(["mainline", ".", "--apply"], source)).rejects.toThrow(
        "pull request"
      )
      expect(await git(primary, "rev-parse", "HEAD")).toBe(base)
    })
  }

  test("refuses invalid sources and a primary checkout on a different branch", async () => {
    const { primary, source, base, root } = await fixture()
    for (const path of [primary, root]) {
      await expect(runWorktree(["mainline", path, "--apply"], source)).rejects.toThrow(
        "linked checkout"
      )
    }
    await git(primary, "switch", "-c", "peer")
    await expect(runWorktree(["mainline", source, "--apply"], primary)).rejects.toThrow(
      "must be on main"
    )
    expect(await git(primary, "rev-parse", "HEAD")).toBe(base)
    expect(await git(primary, "branch", "--show-current")).toBe("peer")
  })

  test("checks git -C policy afresh and never creates a checkout while evaluating", async () => {
    const { primary, source, config } = await fixture()
    const evaluate = (action: string) =>
      evaluatePretooluseTrunkModeWorktreeCreation({
        cwd: source,
        tool_name: "Bash",
        tool_input: { command: `git -C "${primary}" worktree ${action}` },
      })
    const before = await git(primary, "worktree", "list", "--porcelain")
    expect(await evaluate("list --porcelain")).toEqual({})
    const deny = { hookSpecificOutput: { permissionDecision: "deny" } }
    expect(await evaluate("add --detach ../new HEAD")).toMatchObject(deny)
    await Bun.write(config, JSON.stringify({ allowWorktrees: true, trunkMode: true }))
    expect(await evaluate("add --detach ../new HEAD")).toEqual({})
    expect(await evaluate("add -b topic2 ../new")).toMatchObject(deny)
    await Bun.write(config, JSON.stringify({ allowWorktrees: false }))
    expect(await evaluate("add --detach ../new HEAD")).toMatchObject(deny)
    expect(await git(primary, "worktree", "list", "--porcelain")).toBe(before)
  })

  for (const args of [
    ["add"],
    ["mainline"],
    ["list", "--apply"],
    ["mainline", "path", "--force"],
  ]) {
    test(`rejects invalid arguments ${args.join(" ")}`, async () => {
      await expect(runWorktree(args, ".")).rejects.toThrow("Usage")
    })
  }
})
