import { describe, expect, test } from "bun:test"
import { mkdir, readdir, realpath, rename, symlink } from "node:fs/promises"
import { basename, join } from "node:path"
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
  describe("list", () => {
    test("reports each linked checkout independently, including unavailable paths", async () => {
      const { primary, source, root, base, head, config } = await fixture("trunk")
      const merged = join(root, "already merged")
      const stale = join(root, "missing")
      await Bun.write(config, JSON.stringify({ allowWorktrees: true }))
      for (const path of [merged, stale])
        await git(primary, "worktree", "add", "--detach", path, base)
      await rename(stale, join(root, "moved"))
      await Bun.write(config, JSON.stringify({ defaultBranch: "trunk" }))
      const before = await git(primary, "worktree", "list", "--porcelain")
      const list = await runWorktree([], source)
      expect(list).toBe(await runWorktree(["list"], primary))
      const rows = list.split("\nlinked  ")
      expect(rows).toHaveLength(4)
      expect(rows[0]).toBe(`primary  '${primary}'  trunk  ${base.slice(0, 12)}`)
      const row = (path: string) => rows.find((entry) => entry.split("\n", 1)[0]?.includes(path))
      expect(row(source)).toContain(`topic  ${head.slice(0, 12)}`)
      expect(row(source)).toMatch(/mainline +ready.*fast-forward.*1 ahead, 0 behind trunk/)
      expect(row(source)).toMatch(/remove +blocked.*unmerged commits/)
      expect(row(merged)).toMatch(/mainline +already mainlined.*trunk/)
      expect(row(merged)).toMatch(/remove +ready.*primary checkout/)
      expect(row(stale)).toMatch(/mainline +blocked.*prunable/)
      expect(row(stale)).toMatch(/remove +blocked.*prunable/)
      expect(list).not.toContain("--apply")
      expect(await git(primary, "worktree", "list", "--porcelain")).toBe(before)
      expect(await git(primary, "rev-parse", "HEAD")).toBe(base)
      expect(await git(source, "rev-parse", "HEAD")).toBe(head)
    })

    test("blocks an obsolete registration even when its symlink points to a clean checkout", async () => {
      const { primary, source, root } = await fixture()
      await runWorktree(["mainline", source, "--apply"], primary)
      const moved = join(root, "moved")
      await rename(source, moved)
      await symlink(moved, source, "dir")
      const list = await runWorktree(["list"], primary)
      expect(list).toMatch(/mainline +blocked.*registered path/)
      expect(list).toMatch(/remove +blocked.*registered path/)
      await expect(runWorktree(["remove", source], primary)).rejects.toThrow("linked checkout")
      expect(await Bun.file(join(moved, "change.txt")).text()).toBe("linked work\n")
    })

    test("keeps other results when a single inspection fails", async () => {
      const { primary, source, root, base, config } = await fixture()
      const other = join(root, "integrated")
      await Bun.write(config, JSON.stringify({ allowWorktrees: true }))
      await git(primary, "worktree", "add", "--detach", other, base)
      await Bun.write(config, JSON.stringify({ defaultBranch: "main" }))
      const client = getGitClient()
      const calls: string[][] = []
      const list = await withGitClient(
        {
          runSync: client.runSync.bind(client),
          async run(args, options) {
            calls.push(args)
            if (args[1] === source && args.includes("status"))
              return { stdout: "", stderr: "Cannot read linked index", exitCode: 1 }
            return client.run(args, options)
          },
        },
        () => runWorktree(["list"], primary)
      )
      expect(list).toMatch(/mainline +blocked.*Cannot read linked index/)
      expect(list).toMatch(/remove +blocked.*unmerged commits/)
      expect(list).toMatch(/mainline +already mainlined/)
      expect(list).toMatch(/remove +ready/)
      expect(calls.filter((args) => args.includes("worktree"))).toHaveLength(1)
      expect(calls.some((args) => args.includes("merge") || args.includes("log"))).toBe(false)
    })

    test("does not repeat primary checks or write merge objects when histories diverge", async () => {
      const { primary, source, root, base, config } = await fixture()
      const conflict = join(root, "conflict")
      await Bun.write(config, JSON.stringify({ allowWorktrees: true }))
      await git(primary, "worktree", "add", "--detach", conflict, base)
      await Bun.write(config, JSON.stringify({ defaultBranch: "main" }))
      await commitFile(conflict, "primary.txt", "conflict", "conflict")
      const before = await commitFile(primary, "primary.txt", "primary", "advance main")
      const objects = await git(primary, "count-objects", "-v")
      const client = getGitClient()
      let primaryChecks = 0
      const list = await withGitClient(
        {
          runSync: client.runSync.bind(client),
          async run(args, options) {
            if (args[1] === primary && args.includes("status")) primaryChecks++
            return client.run(args, options)
          },
        },
        () => runWorktree(["list"], primary)
      )
      expect(list).toMatch(/mainline +ready.*merge commit.*1 ahead, 1 behind main/)
      expect(list).toMatch(/mainline +blocked.*merge conflicts.*primary\.txt/i)
      expect(list.match(/remove +blocked.*unmerged commits/g)).toHaveLength(2)
      expect(list).not.toContain("git -C")
      expect(primaryChecks).toBe(1)
      expect(await git(primary, "count-objects", "-v")).toBe(objects)
      expect(await git(primary, "rev-parse", "HEAD")).toBe(before)
      expect(await git(source, "status", "--porcelain")).toBe("")
      expect(await Bun.file(join(primary, ".git/MERGE_HEAD")).exists()).toBe(false)
    })
  })

  test.each([false, true])(
    "previews and fast-forwards without deleting the source (detached %p)",
    async (detached) => {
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
      expect(applied).toContain("swiz worktree remove")
      expect(await git(primary, "rev-parse", "HEAD")).toBe(head)
      expect(await Bun.file(join(primary, "change.txt")).text()).toBe("linked work\n")
      expect(await git(source, "rev-parse", "HEAD")).toBe(head)
      expect(await git(source, "status", "--porcelain")).toBe("")
      expect(await runWorktree(["mainline", source, "--apply"], primary)).toContain("already")
    }
  )

  test("leaves dirty, staged and untracked changes in place", async () => {
    const { primary, source, base } = await fixture()
    const apply = () => runWorktree(["mainline", source, "--apply"], primary)
    await Bun.write(join(source, "change.txt"), "unsaved edit")
    expect(await runWorktree(["list"], primary)).toContain(`uncommitted changes in ${source}`)
    await expect(apply()).rejects.toThrow(`uncommitted changes in ${source}`)
    await Bun.write(join(primary, "peer.txt"), "peer work")
    await expect(apply()).rejects.toThrow(`uncommitted changes in ${primary}`)
    await git(primary, "add", "peer.txt")
    expect(await runWorktree([], primary)).toContain(`uncommitted changes in ${primary}`)
    await expect(apply()).rejects.toThrow(`uncommitted changes in ${primary}`)
    expect(await git(primary, "diff", "--cached", "--name-only")).toBe("peer.txt")
    expect(await git(primary, "rev-parse", "HEAD")).toBe(base)
    expect(await Bun.file(join(source, "change.txt")).text()).toBe("unsaved edit")
  })

  test.each([false, true])(
    "merges clean divergence and preserves both parents (detached %p)",
    async (detached) => {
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
    }
  )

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

  test.each([false, true])(
    "does not overwrite an ignored local file (diverged %p)",
    async (diverged) => {
      const { primary, source, base } = await fixture()
      const before = diverged
        ? await commitFile(primary, "other.txt", "other", "advance primary")
        : base
      await Bun.write(join(primary, ".git/info/exclude"), "change.txt\n")
      const local = join(primary, "change.txt")
      await Bun.write(local, "local data")
      expect(await git(primary, "status", "--porcelain")).toBe("")
      expect(await runWorktree(["list"], primary)).toMatch(/mainline +blocked.*change\.txt/)
      expect(await runWorktree(["mainline", source], primary)).not.toContain("--apply")
      await expect(runWorktree(["mainline", source, "--apply"], primary)).rejects.toThrow(
        "change.txt"
      )
      expect(await git(primary, "rev-parse", "HEAD")).toBe(before)
      expect(await Bun.file(local).text()).toBe("local data")
    }
  )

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
    expect(await runWorktree(["list"], primary)).toMatch(
      /mainline +blocked.*operation in progress.*bisect/
    )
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
      expect(await runWorktree(["list"], source)).toMatch(/mainline +blocked.*pull request/)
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
    const list = await runWorktree(["list"], primary)
    expect(list).toMatch(/mainline +blocked.*must be on main/)
    expect(list).toMatch(/remove +blocked.*must be on main/)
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
    const blocked = await evaluate("add --detach ../new HEAD")
    expect(blocked).toMatchObject(deny)
    expect(blocked).toMatchObject({
      hookSpecificOutput: {
        permissionDecisionReason: expect.stringContaining("swiz worktree remove"),
      },
    })
    await Bun.write(config, JSON.stringify({ allowWorktrees: true, trunkMode: true }))
    expect(await evaluate("add --detach ../new HEAD")).toEqual({})
    expect(await evaluate("add -b topic2 ../new")).toMatchObject(deny)
    await Bun.write(config, JSON.stringify({ allowWorktrees: false }))
    expect(await evaluate("add --detach ../new HEAD")).toMatchObject(deny)
    expect(await git(primary, "worktree", "list", "--porcelain")).toBe(before)
  })

  describe("direct git worktree remove", () => {
    function inspect(cwd: string, command: string) {
      return evaluatePretooluseTrunkModeWorktreeCreation({
        cwd,
        tool_name: "Bash",
        tool_input: { command },
      })
    }

    function denied(reason: RegExp) {
      return {
        hookSpecificOutput: {
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringMatching(reason),
        },
      }
    }

    test.each([true, false])(
      "checks history and ignored files without removing anything (detached %p)",
      async (detached) => {
        const { primary, source, config, head } = await fixture("trunk", detached)
        const command = 'git worktree remove -- "../linked checkout"'
        expect(await inspect(primary, command)).toMatchObject(denied(/unmerged/))
        await runWorktree(["mainline", source, "--apply"], primary)
        await commitFile(primary, "later.txt", "later", "advance primary")
        await Bun.write(join(primary, ".git/info/exclude"), ".env\nnode_modules/\ndist/\n")
        await Bun.write(join(source, "node_modules/pkg/index.js"), "generated")
        await Bun.write(join(source, "dist/app.js"), "generated")
        expect(await inspect(primary, command)).toEqual({})
        await Bun.write(join(source, ".env"), "MODE=linked")
        expect(await inspect(primary, command)).toMatchObject(denied(/\.env.*missing/))
        await Bun.write(join(primary, ".env"), "MODE=shared")
        expect(await inspect(primary, command)).toMatchObject(denied(/\.env.*differ/))
        await Bun.write(join(primary, ".env"), "MODE=linked")
        expect(await inspect(primary, command)).toEqual({})
        await Bun.write(config, JSON.stringify({ defaultBranch: "other", allowWorktrees: true }))
        expect(await inspect(primary, command)).toMatchObject(denied(/must be on other/))
        expect(await git(source, "rev-parse", "HEAD")).toBe(head)
        expect(await Bun.file(join(source, ".env")).text()).toBe("MODE=linked")
        expect(await runWorktree(["list"], primary)).toContain(source)
      }
    )

    test("uses each Git and Codex working directory and checks every removal", async () => {
      const { primary, source, root } = await fixture()
      const other = await fixture()
      await runWorktree(["mainline", source, "--apply"], primary)
      await mkdir(join(primary, "subdir"))
      await mkdir(join(other.primary, "subdir"))
      await symlink(other.primary, join(root, "jump"), "dir")
      const throughLink = "jump/../primary checkout"
      expect(await git(root, "-C", throughLink, "rev-parse", "--show-toplevel")).toBe(other.primary)
      // The symlink leads to a different repository even though lexical path folding
      // would select this repository's clean, already-mainlined checkout.
      const otherPath = `${root}/jump/../linked checkout`
      await expect(runWorktree(["remove", otherPath], primary)).rejects.toThrow("linked checkout")
      expect(await runWorktree(["remove", otherPath], other.primary)).toContain("unmerged")
      expect(
        await inspect(root, `git -C "${throughLink}" worktree remove "../linked checkout"`)
      ).toMatchObject(denied(/unmerged/))
      expect(
        await evaluatePretooluseTrunkModeWorktreeCreation({
          cwd: root,
          tool_name: "exec_command",
          tool_input: { workdir: throughLink, cmd: 'git worktree remove "../linked checkout"' },
        })
      ).toMatchObject(denied(/unmerged/))
      const safe =
        'git -C "primary checkout" -C subdir worktree remove "../../linked checkout" 2>&1'
      expect(await inspect(root, safe)).toEqual({})
      expect(
        await inspect(
          primary,
          'git worktree list && git --no-pager worktree remove "linked checkout"'
        )
      ).toEqual({})
      expect(
        await inspect(
          primary,
          'git -c color.ui=false worktree remove --no-force "../linked checkout"'
        )
      ).toEqual({})
      expect(
        await inspect(root, `git -C "${source}" commit --allow-empty -m work && ${safe}`)
      ).toMatchObject(denied(/separately/))
      expect(
        await inspect(source, `git -C "${primary}" worktree remove "${source}"`)
      ).toMatchObject(denied(/outside/))
      const unsafe = `git -C "${other.primary}" worktree remove "../linked checkout"`
      expect(await inspect(root, `${safe} && ${unsafe}`)).toMatchObject(denied(/unmerged/))
      const nested = (workdir: string) =>
        evaluatePretooluseTrunkModeWorktreeCreation({
          cwd: root,
          tool_name: "functions.exec",
          tool_input: { code: `tools.exec_command(${JSON.stringify({ cmd: safe, workdir })})` },
        })
      expect(await nested(root)).toEqual({})
      expect(await nested(other.root)).toMatchObject(denied(/unmerged/))
      expect(await inspect(primary, 'git worktree remove -f "../linked checkout"')).toMatchObject(
        denied(/force/i)
      )
      expect(await inspect(source, "git worktree remove .")).toMatchObject(denied(/outside/))
      expect(await inspect(primary, "git worktree remove .")).toMatchObject(
        denied(/linked checkout/)
      )
      await git(primary, "worktree", "lock", source)
      expect(await inspect(root, safe)).toMatchObject(denied(/locked/))
    })

    test("protects unreferenced detached history even when the current commit was integrated", async () => {
      const { primary, source, head, base } = await fixture("main", true)
      await git(source, "switch", "--detach", base)
      const command = `git worktree remove "${source}"`
      expect(await inspect(primary, command)).toMatchObject(denied(/reflog/))
      await git(primary, "branch", "keep-earlier-tip", head)
      expect(await inspect(primary, command)).toEqual({})
    })
  })

  describe("remove", () => {
    test.each([false, true])(
      "removes only the mainlined checkout on explicit apply (detached %p)",
      async (detached) => {
        const { primary, source, head, root } = await fixture("trunk", detached)
        if (detached) await commitFile(primary, "primary.txt", "primary", "diverge")
        await runWorktree(["mainline", source, "--apply"], primary)
        const tip = await commitFile(primary, "later.txt", "later", "move on")
        await Bun.write(join(primary, "local.txt"), "primary edits")
        const list = await runWorktree(["list"], source)
        expect(list).toMatch(/mainline +already mainlined.*trunk/)
        expect(list).toMatch(/remove +ready.*primary checkout/)
        const preview = await runWorktree(["remove", "../linked checkout"], primary)
        expect(preview).toContain(source)
        expect(preview).toContain("trunk")
        expect(preview).toContain("swiz worktree remove")
        expect(preview).toContain("--apply")
        expect(await git(source, "rev-parse", "HEAD")).toBe(head)
        expect(await runWorktree(["list"], primary)).toContain(source)

        const result = await runWorktree(["remove", source, "--apply"], primary)
        expect(result).toContain("Removed")
        expect(await readdir(root)).not.toContain("linked checkout")
        expect(await runWorktree(["list"], primary)).not.toContain(source)
        expect(await git(primary, "rev-parse", "HEAD")).toBe(tip)
        expect(await Bun.file(join(primary, "local.txt")).text()).toBe("primary edits")
        if (!detached) expect(await git(primary, "rev-parse", "refs/heads/topic")).toBe(head)
      }
    )

    test.each([false, true])(
      "refuses commits absent from the primary history (detached %p)",
      async (detached) => {
        const { primary, source, head } = await fixture("main", detached)
        // Identical file contents do not prove the commit has been integrated.
        await commitFile(primary, "change.txt", "linked work\n", "different history")
        const preview = await runWorktree(["remove", source], primary)
        expect(preview).toMatch(/unmerged/i)
        expect(preview).not.toContain("--apply")
        await expect(runWorktree(["remove", source, "--apply"], primary)).rejects.toThrow(
          /unmerged/i
        )
        expect(await git(source, "rev-parse", "HEAD")).toBe(head)
      }
    )

    test("removes a mainlined checkout with Git-ignored dependencies and build outputs", async () => {
      const { primary, source, root } = await fixture()
      const head = await commitFile(
        source,
        ".gitignore",
        ".swiz/\nnode_modules/\ndist/\n*.generated\n",
        "ignore generated files"
      )
      const files = ["node_modules/pkg/index.js", "packages/web/dist/app.js", "schema.generated"]
      for (const file of files) await Bun.write(join(source, file), "generated")
      expect(await git(source, "status", "--porcelain", "--untracked-files=all")).toBe("")
      await expect(runWorktree(["remove", source, "--apply"], primary)).rejects.toThrow(/unmerged/i)
      await runWorktree(["mainline", source, "--apply"], primary)

      const preview = await runWorktree(["remove", source], primary)
      expect(preview).toContain("--apply")
      expect(preview).toContain("ignored files")
      expect(await runWorktree([], primary)).toMatch(/remove +ready/)
      for (const file of files) expect(await Bun.file(join(source, file)).text()).toBe("generated")
      await runWorktree(["remove", source, "--apply"], primary)
      expect(await readdir(root)).not.toContain("linked checkout")
      expect(await git(primary, "rev-parse", "refs/heads/topic")).toBe(head)
    })

    test("protects an ignored .env until the primary copy matches byte for byte", async () => {
      const { primary, source, root } = await fixture()
      await Bun.write(join(primary, ".git/info/exclude"), ".env\nnode_modules/\n")
      await Bun.write(join(source, "node_modules/pkg/index.js"), "generated")
      const local = join(source, ".env")
      const counterpart = join(primary, ".env")
      await Bun.write(local, "MODE=linked\n")
      await runWorktree(["mainline", source, "--apply"], primary)

      const preview = () => runWorktree(["remove", "."], source)
      const apply = () => runWorktree(["remove", source, "--apply"], primary)
      const missing = await preview()
      const list = await runWorktree(["list"], primary)
      expect(list).toMatch(/mainline +already mainlined/)
      expect(list).toMatch(/remove +blocked.*\.env.*missing/)
      expect(list).not.toContain("MODE=")
      expect(missing).toContain(".env")
      expect(missing).toMatch(/missing.*primary/i)
      expect(missing).not.toContain("--apply")
      expect(missing).not.toContain("MODE=")
      await expect(apply()).rejects.toThrow(/\.env.*missing/i)
      expect(await Bun.file(counterpart).exists()).toBe(false)

      await Bun.write(counterpart, "MODE=linked\n")
      expect(await preview()).toContain("--apply")
      // A same-size edit after a successful preview must invalidate removal.
      await Bun.write(counterpart, "MODE=shared\n")
      await expect(apply()).rejects.toThrow(/\.env.*differ/i)
      const changed = await preview()
      const different = await runWorktree(["list"], primary)
      expect(different).toMatch(/remove +blocked.*\.env.*differ/)
      expect(different).not.toContain("MODE=")
      expect(changed).not.toContain("--apply")
      expect(changed).not.toContain("MODE=")
      expect(await Bun.file(local).text()).toBe("MODE=linked\n")
      expect(await Bun.file(counterpart).text()).toBe("MODE=shared\n")

      await Bun.write(counterpart, "MODE=linked\n")
      expect(await runWorktree(["list"], primary)).toMatch(/remove +ready/)
      await apply()
      expect(await readdir(root)).not.toContain("linked checkout")
      expect(await Bun.file(counterpart).text()).toBe("MODE=linked\n")
    })

    test.each([
      "packages/web/.env.local",
      "local settings/credentials.bin",
      "dist/.env.production",
    ])(
      "checks ignored %s at the same relative path, including inside ignored directories",
      async (file) => {
        const { primary, source } = await fixture()
        await commitFile(
          source,
          ".gitignore",
          ".swiz/\n.env.*\nlocal settings/\ndist/\n",
          "ignore local files"
        )
        await runWorktree(["mainline", source, "--apply"], primary)
        const bytes = new Uint8Array(65_537)
        bytes[bytes.length - 1] = 255
        await Bun.write(join(source, file), bytes)
        await Bun.write(join(primary, basename(file)), bytes)
        expect(await runWorktree(["remove", source], primary)).toContain(file)
        await Bun.write(join(primary, file), bytes.with(-1, 254))
        await expect(runWorktree(["remove", source, "--apply"], primary)).rejects.toThrow(/differ/i)
        expect(await Bun.file(join(source, file)).bytes()).toEqual(bytes)
        await Bun.write(join(primary, file), bytes)
        await runWorktree(["remove", source, "--apply"], primary)
        expect(await Bun.file(join(primary, file)).bytes()).toEqual(bytes)
      }
    )

    test("a symlink back into the worktree is not a preserved copy", async () => {
      const { primary, source } = await fixture()
      await runWorktree(["mainline", source, "--apply"], primary)
      await Bun.write(join(primary, ".git/info/exclude"), ".env\n")
      const local = join(source, ".env")
      await Bun.write(local, "keep this file")
      await symlink(local, join(primary, ".env"))
      await expect(runWorktree(["remove", source, "--apply"], primary)).rejects.toThrow(".env")
      expect(await Bun.file(local).text()).toBe("keep this file")
    })

    test("keeps the checkout when Git cannot enumerate every ignored file", async () => {
      const { primary, source } = await fixture()
      await runWorktree(["mainline", source, "--apply"], primary)
      const client = getGitClient()
      await expect(
        withGitClient(
          {
            runSync: client.runSync.bind(client),
            async run(args, options) {
              const result = await client.run(args, options)
              if (args.includes("ls-files") && args.includes("--ignored"))
                return { ...result, stderr: "warning: could not open directory" }
              return result
            },
          },
          () => runWorktree(["remove", source, "--apply"], primary)
        )
      ).rejects.toThrow("Could not check all ignored files")
      expect(await runWorktree(["list"], primary)).toContain(source)
    })

    test.each(["tracked", "staged", "untracked", "hidden"])(
      "preserves %s local changes",
      async (kind) => {
        const { primary, source, head } = await fixture()
        await runWorktree(["mainline", source, "--apply"], primary)
        await Bun.write(join(source, ".swiz/cache"), "ignored")
        const path = kind === "untracked" ? "local.txt" : "change.txt"
        if (kind === "hidden") await git(source, "update-index", "--assume-unchanged", path)
        await Bun.write(join(source, path), "only here")
        if (kind === "staged") await git(source, "add", path)
        expect(await runWorktree(["list"], primary)).toMatch(
          /remove +blocked.*(uncommitted|assume-unchanged)/
        )
        const preview = await runWorktree(["remove", source], primary)
        expect(preview).not.toContain("--apply")
        const direct = await evaluatePretooluseTrunkModeWorktreeCreation({
          cwd: primary,
          tool_name: "exec_command",
          tool_input: { cmd: `git worktree remove "${source}"` },
        })
        expect(direct).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
        await expect(runWorktree(["remove", source, "--apply"], primary)).rejects.toThrow(
          /uncommitted|assume-unchanged/i
        )
        expect(await git(source, "rev-parse", "HEAD")).toBe(head)
        expect(await Bun.file(join(source, path)).text()).toBe("only here")
        if (kind === "staged") expect(await git(source, "show", ":change.txt")).toBe("only here")
      }
    )

    test("rejects a primary, unrelated, current or locked checkout", async () => {
      const { primary, source, head, root } = await fixture()
      await runWorktree(["mainline", source, "--apply"], primary)
      for (const path of [primary, root]) {
        await expect(runWorktree(["remove", path, "--apply"], primary)).rejects.toThrow(
          "linked checkout"
        )
      }
      expect(await runWorktree(["remove", "."], source)).toContain("primary checkout")
      await expect(runWorktree(["remove", ".", "--apply"], source)).rejects.toThrow(/outside/i)
      const nested = join(source, "subdirectory")
      await mkdir(nested)
      await expect(runWorktree(["remove", "..", "--apply"], nested)).rejects.toThrow(/outside/i)
      await git(primary, "worktree", "lock", source)
      expect(await runWorktree([], primary)).toMatch(/remove +blocked.*locked/)
      expect(await runWorktree(["remove", source], primary)).not.toContain("--apply")
      await expect(runWorktree(["remove", source, "--apply"], primary)).rejects.toThrow(/locked/i)
      expect(await git(source, "rev-parse", "HEAD")).toBe(head)
      expect(await git(primary, "rev-parse", "HEAD")).toBe(head)
    })

    test("refuses a pending operation in the linked checkout", async () => {
      const { primary, source, head } = await fixture()
      await runWorktree(["mainline", source, "--apply"], primary)
      await git(source, "bisect", "start")
      await expect(runWorktree(["remove", source, "--apply"], primary)).rejects.toThrow(
        "Git operation in progress"
      )
      expect(await git(source, "rev-parse", "HEAD")).toBe(head)
    })

    test("never deletes a checkout containing another registered worktree", async () => {
      const { primary, source, head, config } = await fixture()
      const nested = join(source, "nested")
      await runWorktree(["mainline", source, "--apply"], primary)
      await Bun.write(config, JSON.stringify({ allowWorktrees: true }))
      await git(primary, "worktree", "add", "--detach", nested, head)
      await Bun.write(config, JSON.stringify({ defaultBranch: "main" }))
      expect(await runWorktree(["list"], primary)).toMatch(/remove +blocked.*another worktree/)
      await expect(runWorktree(["remove", source, "--apply"], primary)).rejects.toThrow(
        "another worktree"
      )
      expect(await git(nested, "rev-parse", "HEAD")).toBe(head)
      expect(await git(source, "rev-parse", "HEAD")).toBe(head)
    })

    test("rejects a commit made after a safe preview", async () => {
      const { primary, source } = await fixture()
      await runWorktree(["mainline", source, "--apply"], primary)
      expect(await runWorktree(["remove", source], primary)).toContain("--apply")
      await git(source, "commit", "--allow-empty", "-m", "new work")
      await expect(runWorktree(["remove", source, "--apply"], primary)).rejects.toThrow(/unmerged/i)
      expect(await git(source, "log", "-1", "--format=%s")).toBe("new work")
    })

    test("protects an earlier detached commit until a retained ref reaches it", async () => {
      const { primary, source, head, base } = await fixture("main", true)
      await git(source, "switch", "--detach", base)
      const preview = await runWorktree(["remove", source], primary)
      expect(preview).toContain(head)
      expect(await runWorktree(["list"], primary)).toMatch(/remove +blocked.*reflog/)
      expect(preview).not.toContain("--apply")
      await expect(runWorktree(["remove", source, "--apply"], primary)).rejects.toThrow("reflog")
      expect(await git(source, "rev-parse", "HEAD@{1}")).toBe(head)
      await git(primary, "branch", "keep-detached-work", head)
      await runWorktree(["remove", source, "--apply"], primary)
      expect(await git(primary, "rev-parse", "refs/heads/keep-detached-work")).toBe(head)
    })

    test("preserves a new detached commit made during the final safety checks", async () => {
      const { primary, source, head } = await fixture("main", true)
      await runWorktree(["mainline", source, "--apply"], primary)
      const client = getGitClient()
      let latest = ""
      await expect(
        withGitClient(
          {
            runSync: client.runSync.bind(client),
            async run(args, options) {
              const result = await client.run(args, options)
              if (args[1] === source && args.includes("--verify") && args.at(-1) === "HEAD") {
                latest = await commitFile(
                  source,
                  "new.txt",
                  "concurrent work",
                  "advance detached tip"
                )
              }
              return result
            },
          },
          () => runWorktree(["remove", source, "--apply"], primary)
        )
      ).rejects.toThrow("linked checkout changed")
      expect(await git(source, "rev-parse", "HEAD")).toBe(latest)
      expect(await git(primary, "rev-parse", "HEAD")).toBe(head)
    })

    test("protects an unignored file added among build outputs during history inspection", async () => {
      const { primary, source } = await fixture()
      await commitFile(
        source,
        ".gitignore",
        ".swiz/\n!dist/\ndist/*\n!dist/notes.txt\n",
        "keep notes"
      )
      await runWorktree(["mainline", source, "--apply"], primary)
      await Bun.write(join(source, "dist/bundle.js"), "generated")
      await git(source, "config", "--local", "status.showUntrackedFiles", "no")
      expect(await runWorktree(["remove", source], primary)).toContain("--apply")
      const client = getGitClient()
      const local = join(source, "dist/notes.txt")
      await expect(
        withGitClient(
          {
            runSync: client.runSync.bind(client),
            async run(args, options) {
              const result = await client.run(args, options)
              if (args.includes("reflog")) await Bun.write(local, "new local work")
              return result
            },
          },
          () => runWorktree(["remove", source, "--apply"], primary)
        )
      ).rejects.toThrow("uncommitted changes")
      expect(await Bun.file(local).text()).toBe("new local work")
    })

    test("requires the primary default branch even if another branch contains the commit", async () => {
      const { primary, source, head } = await fixture()
      await git(primary, "switch", "-c", "peer", head)
      await expect(runWorktree(["remove", source, "--apply"], primary)).rejects.toThrow(
        "must be on main"
      )
      expect(await git(source, "rev-parse", "HEAD")).toBe(head)
      expect(await git(primary, "branch", "--show-current")).toBe("peer")
    })
  })

  for (const args of [
    ["add"],
    ["mainline"],
    ["list", "--apply"],
    ["mainline", "path", "--force"],
    ["remove"],
    ["remove", "--apply"],
    ["remove", "path", "--force"],
    ["remove", "path", "--apply", "extra"],
  ]) {
    test(`rejects invalid arguments ${args.join(" ")}`, async () => {
      await expect(runWorktree(args, ".")).rejects.toThrow("Usage")
    })
  }
})
