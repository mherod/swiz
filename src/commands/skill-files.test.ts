import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, lstat, mkdir, readdir, rename, symlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { getGitClient } from "../git/client.ts"
import { runCommandInProcess, useTempDir } from "../utils/test-utils.ts"
import { skillCommand } from "./skill.ts"

const { create } = useTempDir("swiz-skill-files-")

async function write(root: string, path: string, data: string | Uint8Array) {
  const file = join(root, path)
  await mkdir(dirname(file), { recursive: true })
  await Bun.write(file, data)
}

async function fixture() {
  const home = await create()
  const source = join(home, ".claude/skills/example")
  const target = (agent: string) => join(home, `.${agent}/skills/example`)
  const run = (mode: string, agent: string, ...flags: string[]) =>
    runCommandInProcess(skillCommand, [mode, "--from", "claude", "--to", agent, ...flags], {
      cwd: home,
      env: { HOME: home },
    })
  await write(source, "SKILL.md", "Root\n")
  return { source, target, run, home }
}

async function git(home: string, ...args: string[]) {
  const result = await getGitClient().run(args, {
    cwd: join(home, ".claude"),
    env: { HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
  })
  expect(result.exitCode, result.stderr).toBe(0)
}

async function stageAssets(home: string, source: string) {
  await write(source, "qq/SKILL.md", "---\nallowed-tools: Bash\n---\nUse Bash\n")
  await chmod(join(source, "qq/SKILL.md"), 0o751)
  await write(source, "assets/plants/.gitignore", "*.tmp\n")
  await write(source, ".templates/a b/guide.md", "Use Bash\n")
  await write(source, ".templates/binary", new Uint8Array([0, 255, 3]))
  // The skills directory is below the checkout. Staged additions have no HEAD history.
  await git(home, "init", "--quiet")
  await git(home, "add", "--force", "--", "skills")
  for (const path of [
    ".env",
    ".templates/a b/local.md",
    "assets/.DS_Store",
    "assets/.git/config",
    "assets/node_modules/pkg/SKILL.md",
  ]) {
    await write(source, path, "local only\n")
  }
  await write(source, "references/draft.md", "Use Bash\n")
  await write(source, "references/private.md", "Private notes\n")
  await chmod(join(source, "references/private.md"), 0o600)
}

async function checkContents(target: string, tool: string) {
  const files = await readdir(target, { recursive: true })
  expect(files.sort()).toEqual([
    ".templates",
    ".templates/a b",
    ".templates/a b/guide.md",
    ".templates/binary",
    "SKILL.md",
    "assets",
    "assets/plants",
    "assets/plants/.gitignore",
    "qq",
    "qq/SKILL.md",
    "references",
    "references/draft.md",
    "references/private.md",
  ])
  expect((await lstat(join(target, "qq/SKILL.md"))).mode & 0o777).toBe(0o751)
  expect((await lstat(join(target, "references/private.md"))).mode & 0o777).toBe(0o600)
  expect(await Bun.file(join(target, "qq/SKILL.md")).text()).toBe(
    `---\nallowed-tools: ${tool}\n---\nUse ${tool}\n`
  )
  for (const path of [".templates/a b/guide.md", "references/draft.md"]) {
    expect(await Bun.file(join(target, path)).text()).toBe(`Use ${tool}\n`)
  }
  expect(await Bun.file(join(target, "assets/plants/.gitignore")).text()).toBe("*.tmp\n")
  const binary = await Bun.file(join(target, ".templates/binary")).bytes()
  expect(binary).toEqual(new Uint8Array([0, 255, 3]))
}

describe("swiz skill file selection", () => {
  for (const mode of ["--convert", "--sync"]) {
    test(`${mode} transfers nested entrypoints and only tracked hidden assets`, async () => {
      const { source, target, run, home } = await fixture()
      await stageAssets(home, source)
      const preview = await run(mode, "codex", "--dry-run")
      expect(preview.exitCode, preview.stderr).toBe(0)
      expect(existsSync(target("codex"))).toBe(false)
      const result = await run(mode, "codex")
      expect(result.exitCode, result.stderr).toBe(0)
      await checkContents(target("codex"), "shell_command")
      const repeated = await run("--sync", "codex", "--dry-run")
      expect(repeated.stdout).toContain("1 unchanged, 0 skipped")
      const gemini = await run(mode, "gemini", ...(mode === "--convert" ? ["example"] : []))
      expect(gemini.exitCode, gemini.stderr).toBe(0)
      await checkContents(target("gemini"), "run_shell_command")
      expect(await Bun.file(join(source, "qq/SKILL.md")).text()).toContain("Use Bash")
      expect(await Bun.file(join(source, ".env")).text()).toBe("local only\n")
    })

    test(`${mode} skips hidden files without Git evidence`, async () => {
      const { source, target, run } = await fixture()
      await write(source, "sub/SKILL.md", "Use Bash\n")
      await write(source, ".env", "local only\n")
      await write(source, ".private/SKILL.md", "local only\n")
      const result = await run(mode, "gemini")
      expect(result.exitCode, result.stderr).toBe(0)
      const files = await readdir(target("gemini"), { recursive: true })
      expect(files.sort()).toEqual(["SKILL.md", "sub", "sub/SKILL.md"])
    })
  }

  test("incremental sync converts additions even when the root names no tools", async () => {
    const { source, target, run, home } = await fixture()
    expect((await run("--sync", "codex")).exitCode).toBe(0)
    await stageAssets(home, source)
    const preview = await run("--sync", "codex", "--dry-run")
    expect(preview.stdout).toContain("add example/qq/SKILL.md")
    expect(preview.stdout).not.toContain("local.md")
    expect(existsSync(join(target("codex"), "qq"))).toBe(false)
    const update = await run("--sync", "codex")
    expect(update.exitCode, update.stderr).toBe(0)
    await checkContents(target("codex"), "shell_command")
    expect((await run("--sync", "codex")).stdout).toContain("1 unchanged")
  })

  test("an updated nested skill can gain its first tool reference", async () => {
    const { source, target, run, home } = await fixture()
    await write(source, "qq/SKILL.md", "No tools yet\n")
    await git(home, "init", "--quiet")
    await git(home, "add", "--", "skills")
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"]
    await git(home, ...identity, "commit", "-m", "v1")
    expect((await run("--sync", "codex")).exitCode).toBe(0)
    await write(source, "qq/SKILL.md", "Use Bash\n")
    const result = await run("--sync", "codex")
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stdout).toContain("1 updated")
    expect(await Bun.file(join(target("codex"), "qq/SKILL.md")).text()).toBe("Use shell_command\n")
  })

  test("conflict replacement uses the same selection as a fresh sync", async () => {
    const { source, target, run, home } = await fixture()
    await stageAssets(home, source)
    await write(target("gemini"), "SKILL.md", "Other run_shell_command\n")
    await write(target("gemini"), "stale.md", "old\n")
    const result = await run("--sync", "gemini", "--overwrite")
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stdout).toContain("overwritten example")
    await checkContents(target("gemini"), "run_shell_command")
  })

  test("named conversion repairs an incomplete tree only with overwrite", async () => {
    const { source, target, run, home } = await fixture()
    await stageAssets(home, source)
    await write(target("codex"), "SKILL.md", "Existing\n")
    await write(target("codex"), ".env", "local target\n")
    await write(target("codex"), "references/private.md", "Old notes\n")
    await chmod(join(target("codex"), "references/private.md"), 0o644)
    const skipped = await run("--convert", "codex", "example")
    expect(skipped.stdout).toContain("skipped example")
    expect(existsSync(join(target("codex"), "qq"))).toBe(false)
    // Membership comes from the index, content from the working copy.
    await write(source, "assets/plants/.gitignore", "*.log\n")
    const result = await run("--convert", "codex", "example", "--overwrite")
    expect(result.exitCode, result.stderr).toBe(0)
    expect(await Bun.file(join(target("codex"), "qq/SKILL.md")).text()).toContain("shell_command")
    expect(await Bun.file(join(target("codex"), "assets/plants/.gitignore")).text()).toBe("*.log\n")
    expect(await Bun.file(join(target("codex"), ".env")).text()).toBe("local target\n")
    expect((await lstat(join(target("codex"), "references/private.md"))).mode & 0o777).toBe(0o600)
  })

  test("two-way sync filters new copies without re-exporting local hidden files", async () => {
    const { source, target, home } = await fixture()
    await stageAssets(home, source)
    const sync = () =>
      runCommandInProcess(skillCommand, ["--sync-all", "--agents", "claude,codex,gemini"], {
        cwd: home,
        env: { HOME: home },
      })
    expect((await sync()).exitCode).toBe(0)
    await checkContents(target("codex"), "shell_command")
    await checkContents(target("gemini"), "run_shell_command")
    await write(target("gemini"), ".personal", "local target\n")
    const second = await sync()
    expect(second.exitCode, second.stderr).toBe(0)
    expect(second.stdout).toContain("4 unchanged")
    expect(existsSync(join(source, ".personal"))).toBe(false)
    expect(existsSync(join(target("codex"), ".personal"))).toBe(false)
    expect(await Bun.file(join(target("gemini"), ".personal")).text()).toBe("local target\n")
  })

  test("sync from a linked skill converts a copy without writing to its source", async () => {
    const { source, target, run, home } = await fixture()
    const actual = join(home, "library")
    await rename(source, actual)
    await symlink(actual, source)
    await write(actual, "nested/SKILL.md", "Use Bash\n")
    const result = await run("--sync", "codex")
    expect(result.exitCode, result.stderr).toBe(0)
    expect((await lstat(target("codex"))).isDirectory()).toBe(true)
    const nested = join(target("codex"), "nested/SKILL.md")
    expect(await Bun.file(nested).text()).toBe("Use shell_command\n")
    expect(await Bun.file(join(actual, "nested/SKILL.md")).text()).toBe("Use Bash\n")
  })

  test("an unreadable Git index stops both modes before replacing a target", async () => {
    const { source, target, run, home } = await fixture()
    await stageAssets(home, source)
    await write(home, ".claude/.git/index", "invalid index\n")
    await write(target("codex"), "SKILL.md", "Existing\n")
    for (const mode of ["--convert", "--sync"]) {
      const result = await run(mode, "codex", "--overwrite")
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain("Cannot identify tracked skill files")
      expect(await Bun.file(join(target("codex"), "SKILL.md")).text()).toBe("Existing\n")
      expect(await readdir(target("codex"))).toEqual(["SKILL.md"])
    }
  })

  test("conversion never writes nested entrypoints through a target symlink", async () => {
    const { source, target, run, home } = await fixture()
    await write(source, "qq/SKILL.md", "Use Bash\n")
    await write(home, "outside/SKILL.md", "private\n")
    await mkdir(target("codex"), { recursive: true })
    await symlink(join(home, "outside"), join(target("codex"), "qq"))
    const result = await run("--convert", "codex", "--overwrite")
    expect(result.exitCode).not.toBe(0)
    expect(await Bun.file(join(home, "outside/SKILL.md")).text()).toBe("private\n")
  })

  test("incremental sync never stages nested additions through a linked target", async () => {
    const { source, target, run, home } = await fixture()
    await write(source, "qq/SKILL.md", "Use Bash\n")
    await write(home, "outside/SKILL.md", "Root\n")
    await mkdir(dirname(target("codex")), { recursive: true })
    await symlink(join(home, "outside"), target("codex"))
    const result = await run("--sync", "codex")
    expect(result.exitCode).not.toBe(0)
    expect(await readdir(join(home, "outside"))).toEqual(["SKILL.md"])
    expect((await lstat(target("codex"))).isSymbolicLink()).toBe(true)
  })
})
