import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, mkdir, symlink } from "node:fs/promises"
import { join, resolve } from "node:path"
import { useTempDir } from "./utils/test-utils.ts"

const tmp = useTempDir("swiz-git-hooks-prepare-")
const preparePath = resolve(import.meta.dir, "../scripts/git-hooks.sh")
const events = ["pre-commit", "commit-msg", "pre-push"]
const supportsConfigHooks = [0, 1].includes(
  Bun.spawnSync(["git", "hook", "list", "pre-commit"], { timeout: 5000 }).exitCode
)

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
      LC_ALL: "C",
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
  return run(["sh", preparePath, "prepare"], fixture)
}

async function configure(fixture: Fixture, ...args: string[]) {
  const result = await run(["git", "config", ...args], fixture)
  expect(result.exitCode, result.output).toBe(0)
}

describe("Git hook installation", () => {
  test("installs all three events idempotently without changing hooksPath", async () => {
    const fixture = await createFixture()
    const result = await prepare(fixture)
    expect(result.exitCode, result.output).toBe(0)
    expect((await prepare(fixture)).exitCode).toBe(0)
    expect((await run(["git", "config", "--get", "core.hooksPath"], fixture)).exitCode).toBe(1)
    // Replace only the fixture's dispatcher. Real Git must forward argv and propagate failure.
    await Bun.write(join(fixture.cwd, "scripts/git-hooks.sh"), 'echo "$1|$2|$#"\nexit 23\n')
    for (const event of events) {
      if (supportsConfigHooks) {
        const listed = await run(["git", "hook", "list", event], fixture)
        expect(listed.output).toBe(`swiz-${event}\n`)
      }
      const hook = await run(["git", "hook", "run", event, "--", "two words"], fixture)
      expect(hook.exitCode, hook.output).not.toBe(0)
      expect(hook.output).toContain(`${event}|two words|2`)
    }
  })

  test("keeps existing default file hooks from running twice", async () => {
    const fixture = await createFixture()
    const file = join(fixture.cwd, ".git/hooks/pre-commit")
    await Bun.write(file, '#!/bin/sh\nexec sh scripts/git-hooks.sh pre-commit "$@"\n')
    await chmod(file, 0o755)
    const result = await prepare(fixture)
    expect(result.exitCode, result.output).toBe(0)
    await Bun.write(join(fixture.cwd, "scripts/git-hooks.sh"), 'echo "swiz-$1"\n')
    for (const event of events) {
      const actual = await run(["git", "hook", "run", event], fixture)
      expect(actual).toEqual({ exitCode: 0, output: `swiz-${event}\n` })
    }
  })

  test("does not install into an ancestor repository", async () => {
    const fixture = await createFixture()
    await configure(fixture, "--global", "core.hooksPath", "managed")
    const config = Bun.file(join(fixture.cwd, ".git/config"))
    const before = await config.text()
    const nested = join(fixture.cwd, "dependency")
    await mkdir(nested)
    expect((await prepare({ ...fixture, cwd: nested })).exitCode).toBe(0)
    expect(await config.text()).toBe(before)
  })

  test.each(["global", "local", "system"])("preserves %s hook ownership", async (scope) => {
    const fixture = await createFixture()
    const hooksPath = join(fixture.cwd, "managed hooks")
    await mkdir(hooksPath)
    const hook = join(hooksPath, "pre-commit")
    const original = "#!/bin/sh\necho managed-hook\nexit 91\n"
    await Bun.write(hook, original)
    await chmod(hook, 0o755)
    await configure(fixture, `--${scope}`, "core.hooksPath", hooksPath)
    const pathConfig = ["git", "config", "--show-origin", "--get-all", "core.hooksPath"]
    const configBefore = await run(pathConfig, fixture)
    const result = await prepare(fixture)
    expect(result.exitCode, result.output).toBe(0)
    expect(await Bun.file(hook).text()).toBe(original)
    expect(await Bun.file(`${hook}.old`).exists()).toBe(false)
    expect(await Bun.file(join(fixture.cwd, ".git/hooks/pre-commit")).exists()).toBe(false)
    expect(await run(pathConfig, fixture)).toEqual(configBefore)
    await Bun.write(join(fixture.cwd, "scripts/git-hooks.sh"), 'echo "swiz-$1"\n')
    const actual = await run(["git", "hook", "run", "pre-commit"], fixture)
    expect(actual.exitCode).not.toBe(0)
    expect(actual.output).toContain("managed-hook")
    if (supportsConfigHooks) expect(actual.output).toContain("swiz-pre-commit")
    else expect(result.output).toContain("installation skipped")
  })

  test("preserves a missing external directory and its global configuration", async () => {
    const fixture = await createFixture()
    const hooksPath = join(fixture.cwd, "missing hooks")
    expect(
      (await run(["git", "config", "--global", "core.hooksPath", hooksPath], fixture)).exitCode
    ).toBe(0)
    const before = await Bun.file(fixture.env.GIT_CONFIG_GLOBAL!).text()
    const result = await prepare(fixture)
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain(`configured hook directory is missing: ${hooksPath}`)
    expect(existsSync(hooksPath)).toBe(false)
    expect(await Bun.file(fixture.env.GIT_CONFIG_GLOBAL!).text()).toBe(before)
    expect(await Bun.file(join(fixture.cwd, ".git/hooks/pre-commit")).exists()).toBe(false)
  })

  test.each(["", "/dev/null"])("respects an explicitly disabled hooksPath %s", async (path) => {
    const fixture = await createFixture()
    await configure(fixture, "--global", "core.hooksPath", path)
    const config = Bun.file(join(fixture.cwd, ".git/config"))
    const before = await config.text()
    const result = await prepare(fixture)
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain("installation skipped")
    expect(await config.text()).toBe(before)
    expect(await Bun.file(join(fixture.cwd, "pre-commit")).exists()).toBe(false)
    expect(await Bun.file(join(fixture.cwd, ".git/hooks/pre-commit")).exists()).toBe(false)
  })

  test.skipIf(!supportsConfigHooks)("registers each event once alongside a verifier", async () => {
    const fixture = await createFixture()
    await configure(fixture, "--global", "core.hooksPath", join(fixture.cwd, "missing hooks"))
    await configure(fixture, "--local", "hook.verifier.command", "echo verifier")
    await configure(fixture, "--local", "hook.verifier.event", "pre-push")
    const result = await prepare(fixture)
    expect(result.exitCode, result.output).toBe(0)
    const config = Bun.file(join(fixture.cwd, ".git/config"))
    const before = await config.text()
    expect((await prepare(fixture)).exitCode).toBe(0)
    expect(await config.text()).toBe(before)
    await Bun.write(join(fixture.cwd, "scripts/git-hooks.sh"), 'echo "$1|$2|$#"\nexit 23\n')
    for (const event of events) {
      const listed = await run(["git", "hook", "list", "--show-scope", event], fixture)
      const verifier = event === "pre-push" ? "local\tverifier\n" : ""
      expect(listed.output).toBe(`${verifier}local\tswiz-${event}\n`)
      const actual = await run(["git", "hook", "run", event, "--", "two words"], fixture)
      expect(actual.exitCode).not.toBe(0)
      expect(actual.output).toContain(`${event}|two words|2`)
      if (event === "pre-push") expect(actual.output).toContain("verifier")
    }
  })

  test.skipIf(!supportsConfigHooks)(
    "refuses a name collision before writing any hook",
    async () => {
      const fixture = await createFixture()
      await configure(fixture, "--global", "core.hooksPath", "managed")
      await configure(fixture, "--global", "hook.swiz-pre-push.command", "echo custom")
      const config = Bun.file(join(fixture.cwd, ".git/config"))
      const before = await config.text()
      const result = await prepare(fixture)
      expect(result.exitCode).not.toBe(0)
      expect(result.output).toContain("swiz-pre-push")
      expect(await config.text()).toBe(before)
    }
  )

  test.skipIf(!supportsConfigHooks)("honours disabled events and named hooks", async () => {
    const fixture = await createFixture()
    await configure(fixture, "--global", "core.hooksPath", "managed")
    await configure(fixture, "--global", "hook.pre-commit.enabled", "false")
    await configure(fixture, "--local", "hook.swiz-commit-msg.enabled", "false")
    const result = await prepare(fixture)
    expect(result.exitCode, result.output).toBe(0)
    expect(result.output).toContain("disabled Git hook swiz-pre-commit")
    expect(result.output).toContain("disabled Git hook swiz-commit-msg")
    const config = await Bun.file(join(fixture.cwd, ".git/config")).text()
    expect(config).not.toContain("scripts/git-hooks.sh pre-commit")
    expect(config).not.toContain("scripts/git-hooks.sh commit-msg")
    expect(config).toContain("scripts/git-hooks.sh pre-push")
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

// PROCESS_CONTRACT_TEST: use the real Git lifecycle, Bun, lint-staged, Biome
// and commitlint. Keep the daemon and unrelated project-wide tasks in the fixture.
test.skipIf(!supportsConfigHooks)(
  "git commit stores lint-staged fixes even when the managed directory is missing",
  async () => {
    const fixture = await createFixture()
    const { cwd, env } = fixture
    const root = resolve(import.meta.dir, "..")
    await symlink(join(root, "node_modules"), join(cwd, "node_modules"))
    await symlink(process.execPath, join(cwd, "bun"))
    await symlink(process.execPath, join(cwd, "bunx"))
    await symlink(Bun.which("git")!, join(cwd, "git"))
    env.PATH = `${cwd}:/usr/bin:/bin`
    await configure(fixture, "--global", "core.hooksPath", join(cwd, "missing hooks"))
    await configure(fixture, "--local", "user.name", "Swiz Test")
    await configure(fixture, "--local", "user.email", "swiz@example.test")
    await Bun.write(
      join(cwd, "commitlint.config.cjs"),
      Bun.file(join(root, "commitlint.config.cjs"))
    )
    await Bun.write(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { lint: "true", typecheck: "true" } })
    )
    await Bun.write(
      join(cwd, ".lintstagedrc.json"),
      JSON.stringify({ "*.ts": "biome format --write" })
    )
    await Bun.write(join(cwd, "scripts/check-disk-space.ts"), "")
    await Bun.write(join(cwd, "index.ts"), 'if (Bun.argv[2] === "dispatch") await Bun.stdin.text()')
    const result = await prepare(fixture)
    expect(result.exitCode, result.output).toBe(0)
    const filename = "staged example.ts"
    const source = "export const answer=42"
    await Bun.write(join(cwd, filename), source)
    expect((await run(["git", "add", "--", filename], fixture)).exitCode).toBe(0)
    expect((await run(["git", "show", `:${filename}`], fixture)).output).toBe(source)
    const commit = await run(["git", "commit", "-m", "test(hooks): format staged source"], fixture)
    expect(commit.exitCode, commit.output).toBe(0)
    const landed = await run(["git", "show", `HEAD:${filename}`], fixture)
    expect(landed.output).toBe("export const answer = 42;\n")
  },
  30_000
)
