import { describe, expect, test } from "bun:test"
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { evaluatePretooluseTrunkModeWorktreeCreation } from "../../hooks/pretooluse-trunk-mode-worktree-creation.ts"
import { getGitClient, withGitClient } from "../git/client.ts"
import { useTempDir } from "../utils/test-utils.ts"
import { runWorktree } from "./worktree.ts"

const temp = useTempDir("swiz-worktree-")

async function git(cwd: string, ...args: string[]) {
  const result = await getGitClient().run(args, { cwd })
  if (result.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")} exited ${result.exitCode} in ${cwd}\n${result.stderr}${result.stdout}`
    )
  return result.stdout.trim()
}

async function commitFile(cwd: string, filename: string, contents: string, message: string) {
  await Bun.write(join(cwd, filename), contents)
  await git(cwd, "add", filename)
  await git(cwd, "commit", "-m", message)
  return git(cwd, "rev-parse", "HEAD")
}

async function fixture(branch = "main", detached = false) {
  const root = await realpath(await temp.create())
  const primary = join(root, "primary checkout")
  const source = join(root, "linked checkout")
  await git(root, "init", "-b", branch, primary)
  await git(primary, "config", "user.name", "Test")
  await git(primary, "config", "user.email", "test@example.com")
  // Disposable repositories must not depend on the developer's signing key or file monitor.
  await git(primary, "config", "--local", "commit.gpgsign", "false")
  await git(primary, "config", "--local", "core.fsmonitor", "false")
  const base = await commitFile(primary, ".gitignore", ".swiz/\n", "base")
  const config = join(primary, ".swiz/config.json")
  await Bun.write(config, JSON.stringify({ allowWorktrees: true }))
  const options = detached ? ["--detach"] : ["-b", "topic"]
  await git(primary, "worktree", "add", ...options, source, "HEAD")
  await Bun.write(config, JSON.stringify({ defaultBranch: branch }))
  const head = await commitFile(source, "change.txt", "linked work\n", "linked change")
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
    expect(preview).toContain("fast-forward")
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

  test.each([
    false,
    true,
  ])("merges clean divergence and preserves both parents (detached %p)", async (detached) => {
    const { primary, source, head } = await fixture("trunk", detached)
    const before = await commitFile(primary, "primary.txt", "primary work\n", "advance trunk")
    const preview = await runWorktree(["mainline", source], primary)
    expect(preview).toContain("1 ahead, 1 behind trunk")
    expect(preview).toContain("merge commit")
    expect(preview).toContain("--apply")
    expect(await git(primary, "rev-parse", "HEAD")).toBe(before)
    expect(await Bun.file(join(primary, "change.txt")).exists()).toBe(false)
    expect(await git(primary, "status", "--porcelain")).toBe("")

    const applied = await runWorktree(["mainline", ".", "--apply"], source)
    const merged = await git(primary, "rev-parse", "HEAD")
    expect(applied).toContain("Merged")
    expect(applied).toContain(merged)
    expect(await git(primary, "log", "-1", "--format=%P")).toBe(`${before} ${head}`)
    expect(await Bun.file(join(primary, "primary.txt")).text()).toBe("primary work\n")
    expect(await Bun.file(join(primary, "change.txt")).text()).toBe("linked work\n")
    expect(await git(primary, "status", "--porcelain")).toBe("")
    expect(await git(source, "rev-parse", "HEAD")).toBe(head)
    expect(await git(source, "status", "--porcelain")).toBe("")
    expect(await runWorktree(["mainline", source, "--apply"], primary)).toContain("already")
    expect(await git(primary, "rev-parse", "HEAD")).toBe(merged)
  })

  test("accepts non-overlapping edits to the same file", async () => {
    const { primary, source } = await fixture()
    await commitFile(primary, ".gitignore", "primary.log\n.swiz/\n", "primary ignores")
    await commitFile(source, ".gitignore", ".swiz/\nlinked.log\n", "linked ignores")
    await runWorktree(["mainline", source, "--apply"], primary)
    expect(await Bun.file(join(primary, ".gitignore")).text()).toBe(
      "primary.log\n.swiz/\nlinked.log\n"
    )
  })

  test("stops if the primary checkout advances during the merge check", async () => {
    const { primary, source, head } = await fixture()
    await commitFile(primary, "primary.txt", "first", "advance primary")
    const client = getGitClient()
    let latest = ""
    const apply = () => runWorktree(["mainline", source, "--apply"], primary)
    await expect(
      withGitClient(
        {
          runSync: client.runSync.bind(client),
          async run(args, options) {
            const result = await client.run(args, options)
            if (args.includes("merge-tree")) {
              latest = await commitFile(primary, "change.txt", "concurrent work", "advance again")
            }
            return result
          },
        },
        apply
      )
    ).rejects.toThrow("HEAD changed")
    expect(await git(primary, "rev-parse", "HEAD")).toBe(latest)
    expect(await git(primary, "status", "--porcelain")).toBe("")
    expect(await git(source, "rev-parse", "HEAD")).toBe(head)
  })

  test("fails closed when Git cannot find a shared history", async () => {
    const { primary, source, base } = await fixture()
    await git(source, "switch", "--orphan", "independent")
    const head = await commitFile(source, "other.txt", "unrelated", "independent history")
    const preview = await runWorktree(["mainline", source], primary)
    expect(preview).toContain("could not check the merge")
    expect(preview).not.toContain("--apply")
    await expect(runWorktree(["mainline", source, "--apply"], primary)).rejects.toThrow(
      "could not check the merge"
    )
    expect(await git(primary, "rev-parse", "HEAD")).toBe(base)
    expect(await git(source, "rev-parse", "HEAD")).toBe(head)
  })

  test("rejects a conflicting merge without touching either checkout or starting a merge", async () => {
    const { primary, source, head } = await fixture()
    const before = await commitFile(primary, "change.txt", "primary work\n", "incompatible change")
    const preview = await runWorktree(["mainline", source], primary)
    expect(preview).toContain("1 ahead, 1 behind")
    expect(preview).toMatch(/merge conflicts/i)
    expect(preview).not.toContain("--apply")
    await expect(runWorktree(["mainline", source, "--apply"], primary)).rejects.toThrow(
      /merge conflicts/i
    )
    expect(await git(primary, "rev-parse", "HEAD")).toBe(before)
    expect(await git(source, "rev-parse", "HEAD")).toBe(head)
    expect(await Bun.file(join(primary, ".git/MERGE_HEAD")).exists()).toBe(false)
    expect(await Bun.file(join(primary, "change.txt")).text()).toBe("primary work\n")
    expect(await Bun.file(join(source, "change.txt")).text()).toBe("linked work\n")
    expect(await git(source, "status", "--porcelain")).toBe("")
    expect(await git(primary, "status", "--porcelain")).toBe("")
  })

  test.each([
    false,
    true,
  ])("does not overwrite an ignored local file (diverged %p)", async (diverged) => {
    const { primary, source, base } = await fixture()
    const before = diverged
      ? await commitFile(primary, "other.txt", "other", "advance primary")
      : base
    await Bun.write(join(primary, ".git/info/exclude"), "change.txt\n")
    const local = join(primary, "change.txt")
    await Bun.write(local, "local data")
    expect(await git(primary, "status", "--porcelain")).toBe("")
    await expect(runWorktree(["mainline", source, "--apply"], primary)).rejects.toThrow(
      "change.txt"
    )
    expect(await git(primary, "rev-parse", "HEAD")).toBe(before)
    expect(await Bun.file(local).text()).toBe("local data")
  })

  test.each([
    ["cache", "cache/data.txt"],
    ["cache/data.txt", "cache"],
    ["CACHE/data.txt", "cache/data.txt"],
  ])("protects ignored %s when the merge adds %s", async (local, incoming) => {
    const { primary, source } = await fixture()
    const before = await commitFile(primary, "other.txt", "primary", "advance primary")
    await commitFile(source, incoming, "new content", "add a path")
    await git(primary, "config", "--local", "core.ignorecase", "true")
    await Bun.write(join(primary, ".git/info/exclude"), "cache\n")
    await Bun.write(join(primary, local), "local data")
    await expect(runWorktree(["mainline", source, "--apply"], primary)).rejects.toThrow(local)
    expect(await git(primary, "rev-parse", "HEAD")).toBe(before)
    expect(await Bun.file(join(primary, local)).text()).toBe("local data")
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
      const before = policy.collaborationMode
        ? await commitFile(primary, "primary.txt", "primary work", "advance primary")
        : base
      await Bun.write(config, JSON.stringify({ defaultBranch: "main", ...policy }))
      const preview = await runWorktree(["mainline", "."], source)
      expect(preview).toContain("linked change")
      expect(preview).toContain("pull request")
      expect(preview).not.toContain("--apply")
      await expect(runWorktree(["mainline", ".", "--apply"], source)).rejects.toThrow(
        "pull request"
      )
      expect(await git(primary, "rev-parse", "HEAD")).toBe(before)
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
