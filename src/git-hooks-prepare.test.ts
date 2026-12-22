import { describe, expect, test } from "bun:test"
import { mkdir, symlink } from "node:fs/promises"
import { join, resolve } from "node:path"
import { useTempDir } from "./utils/test-utils.ts"

const tmp = useTempDir("swiz-git-hooks-prepare-")
const preparePath = resolve(import.meta.dir, "../scripts/git-hooks.sh")

interface Fixture {
  cwd: string
  env: Record<string, string | undefined>
}

async function run(args: string[], fixture: Fixture) {
  const proc = Bun.spawn(args, { ...fixture, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, output: stdout + stderr }
}

async function createFixture(): Promise<Fixture> {
  const cwd = await tmp.create()
  const fixture = {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      XDG_CONFIG_HOME: join(cwd, ".config"),
      GIT_CONFIG_GLOBAL: join(cwd, "global.gitconfig"),
      GIT_CONFIG_SYSTEM: join(cwd, "system.gitconfig"),
      GIT_CONFIG_NOSYSTEM: "0",
      GIT_CONFIG_COUNT: "0",
      AI_TEST_NO_BACKEND: "1",
    },
  }
  await Bun.write(fixture.env.GIT_CONFIG_GLOBAL, "")
  await Bun.write(fixture.env.GIT_CONFIG_SYSTEM, "")
  expect((await run(["git", "init", "--quiet"], fixture)).exitCode).toBe(0)
  await Bun.write(join(cwd, "scripts/git-hooks.sh"), await Bun.file(preparePath).text())
  return fixture
}

function prepare(fixture: Fixture) {
  return run(["sh", "scripts/git-hooks.sh", "prepare"], fixture)
}

describe("Git hook installation", () => {
  test("installs all three launchers idempotently without changing hooksPath", async () => {
    const fixture = await createFixture()
    const result = await prepare(fixture)
    expect(result.exitCode, result.output).toBe(0)
    expect((await prepare(fixture)).exitCode).toBe(0)
    expect((await run(["git", "config", "--get", "core.hooksPath"], fixture)).exitCode).toBe(1)
    // Replace only the fixture's dispatcher. Real Git must forward argv and propagate failure.
    await Bun.write(join(fixture.cwd, "scripts/git-hooks.sh"), 'echo "$1|$2|$#"\nexit 23\n')
    for (const event of ["pre-commit", "commit-msg", "pre-push"]) {
      const hook = await run(["git", "hook", "run", event, "--", "two words"], fixture)
      expect(hook.exitCode, hook.output).not.toBe(0)
      expect(hook.output).toContain(`${event}|two words|2`)
    }
  })

  test.each(["global", "local", "system"])("preserves %s hook ownership", async (scope) => {
    const fixture = await createFixture()
    const hooksPath = join(fixture.cwd, "managed hooks")
    await mkdir(hooksPath)
    const hook = join(hooksPath, "pre-commit")
    const original = "#!/bin/sh\nexit 91\n"
    await Bun.write(hook, original)
    expect(
      (await run(["git", "config", `--${scope}`, "core.hooksPath", hooksPath], fixture)).exitCode
    ).toBe(0)
    const configBefore = await run(["git", "config", "--show-origin", "--list"], fixture)
    const result = await prepare(fixture)
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain("installation skipped")
    expect(await Bun.file(hook).text()).toBe(original)
    expect(await Bun.file(`${hook}.old`).exists()).toBe(false)
    expect(await Bun.file(join(fixture.cwd, ".git/hooks/pre-commit")).exists()).toBe(false)
    expect(await run(["git", "config", "--show-origin", "--list"], fixture)).toEqual(configBefore)
  })

  test("reports a missing external directory without changing the configuration", async () => {
    const fixture = await createFixture()
    const hooksPath = join(fixture.cwd, "missing hooks")
    expect(
      (await run(["git", "config", "--global", "core.hooksPath", hooksPath], fixture)).exitCode
    ).toBe(0)
    const before = await Bun.file(fixture.env.GIT_CONFIG_GLOBAL!).text()
    const result = await prepare(fixture)
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain(`configured hook directory is missing: ${hooksPath}`)
    expect(result.output).toContain("does not install Git hooks")
    expect(await Bun.file(fixture.env.GIT_CONFIG_GLOBAL!).text()).toBe(before)
    expect(await Bun.file(join(fixture.cwd, ".git/hooks/pre-commit")).exists()).toBe(false)
  })

  test("preserves an explicitly empty hooksPath", async () => {
    const fixture = await createFixture()
    expect((await run(["git", "config", "--global", "core.hooksPath", ""], fixture)).exitCode).toBe(
      0
    )
    const result = await prepare(fixture)
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain("installation skipped")
    expect(await Bun.file(join(fixture.cwd, "pre-commit")).exists()).toBe(false)
    expect(await Bun.file(join(fixture.cwd, ".git/hooks/pre-commit")).exists()).toBe(false)
  })

  test("propagates malformed Git configuration errors", async () => {
    const fixture = await createFixture()
    await Bun.write(fixture.env.GIT_CONFIG_GLOBAL!, "[broken\n")
    const result = await prepare(fixture)
    expect(result.exitCode).not.toBe(0)
    expect(result.output).toContain("Cannot inspect Git hook configuration")
  })

  test("preserves custom hooks without leaving a partial installation", async () => {
    const fixture = await createFixture()
    const custom = join(fixture.cwd, ".git/hooks/pre-push")
    const contents = '#!/bin/sh\ntouch executed\ncall_lefthook run "pre-push" "$@"\n'
    await Bun.write(custom, contents)
    const result = await prepare(fixture)
    expect(result.exitCode).not.toBe(0)
    expect(result.output).toContain("preserving existing hook")
    expect(await Bun.file(custom).text()).toBe(contents)
    expect(await Bun.file(join(fixture.cwd, "executed")).exists()).toBe(false)
    expect(await Bun.file(`${custom}.before-swiz`).exists()).toBe(false)
    expect(await Bun.file(join(fixture.cwd, ".git/hooks/pre-commit")).exists()).toBe(false)
  })

  test("refuses to write through a dangling hook symlink", async () => {
    const fixture = await createFixture()
    const target = join(fixture.cwd, "outside")
    await symlink(target, join(fixture.cwd, ".git/hooks/commit-msg"))
    expect((await prepare(fixture)).exitCode).not.toBe(0)
    expect(await Bun.file(target).exists()).toBe(false)
    expect(await Bun.file(join(fixture.cwd, ".git/hooks/pre-commit")).exists()).toBe(false)
  })
})
