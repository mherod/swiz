import { describe, expect, test } from "bun:test"
import { dirname, join } from "node:path"
import { gitAt } from "../src/utils/git-worktree-state.ts"
import { useTempDir } from "../src/utils/test-utils.ts"

const SHIM_PATH = join(import.meta.dir, "shim.sh")
const tmp = useTempDir("swiz-shim-security-")

async function runShim(
  command: string,
  opts: { stagedFile?: string; matchesHome?: boolean } = {}
): Promise<{
  exitCode: number
  stderr: string
  stdout: string
}> {
  const cwd = await tmp.create()
  const home = join(cwd, "home")
  if (opts.stagedFile) {
    await gitAt(cwd, "init", "-q", "-b", "main")
    await gitAt(cwd, "config", "user.name", "Taylor Reader")
    await gitAt(cwd, "config", "user.email", "taylor@fixture.dev")
    await Bun.write(join(cwd, opts.stagedFile), opts.matchesHome ? `${home}/a` : "~/a")
    await gitAt(cwd, "add", "--", opts.stagedFile)
    // Only the index is authoritative, even if the file on disk now differs.
    await Bun.write(join(cwd, opts.stagedFile), opts.matchesHome ? "~/a" : `${home}/a`)
  }
  const script = [
    "git() { printf 'git:%s\\n' \"$*\"; }",
    "gh() { printf 'gh:%s\\n' \"$*\"; }",
    `source "${SHIM_PATH}"`,
    "SWIZ_SHIM=strict",
    command,
  ].join("\n")
  const proc = Bun.spawn(["/bin/bash", "-c", script], {
    cwd,
    env: {
      ...process.env,
      HOME: home,
      PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
      SWIZ_NO_DAEMON: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stderr, stdout }
}

describe("shell shim Git and GitHub security", () => {
  test("blocks unsafe force pushes after Git global options", async () => {
    const result = await runShim("git -C /tmp/repo push -f origin main")

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("git push --force is blocked")
  })

  test.each(["GIT_DIR", "GIT_CONFIG_PARAMETERS"])(
    "reads the branch but guards changes when %s is set",
    async (name) => {
      const env = `export ${name}="'core.fsmonitor=false'"`
      for (const query of ["branch --show-current", "branch", "branch -a --format=%(refname)"]) {
        const result = await runShim(`${env}; git ${query.replace(/(\S*\(.*)/, "'$1'")}`)
        expect(result.stderr, query).toBe("")
        expect(result.stdout).toBe(`git:${query}\n`)
      }
      for (const change of [
        "branch topic",
        "branch -D topic",
        "commit -m test",
        "push origin main",
      ]) {
        const result = await runShim(`${env}; git ${change}`)
        expect(result.exitCode, change).toBe(1)
        expect(result.stderr).toContain(`${name} is set`)
        expect(result.stdout).toBe("")
      }
    }
  )

  test("allows force-with-lease", async () => {
    const result = await runShim("git push --force-with-lease origin main")

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("git:push --force-with-lease origin main")
  })

  test("denies trailer options without rewriting the message", async () => {
    const result = await runShim(
      "git commit -m 'fix: message' --trailer 'Co-authored-by: Bot <bot@example.com>'"
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("--trailer")
    expect(result.stdout).toBe("")
  })

  test("blocks --no-verify after Git global options", async () => {
    const result = await runShim("git -C /tmp/repo commit --no-verify -m test")

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("--no-verify is blocked")
  })

  test("blocks Co-authored-by in long-form commit messages", async () => {
    const result = await runShim(
      "git commit --message='fix: bug\n\nCo-authored-by: Bot <bot@example.com>'"
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("Co-authored commits are blocked")
  })

  test("blocks Claude Code signatures in combined short flags", async () => {
    const result = await runShim("git commit -am 'Generated with Claude Code'")

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("AI-generation signatures")
  })

  test("blocks both GitHub status bypass flags", async () => {
    const admin = await runShim("gh pr merge 123 --admin")
    const skipStatus = await runShim("gh pr merge 123 --skip-status-check")

    expect(admin.exitCode).toBe(1)
    expect(admin.stderr).toContain("gh --admin is blocked")
    expect(skipStatus.exitCode).toBe(1)
    expect(skipStatus.stderr).toContain("gh --skip-status-check is blocked")
  })

  test("directs stash drops to OID-bound retirement", async () => {
    const result = await runShim("git stash drop stash@{2}")

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("recovery entry")
    expect(result.stderr).toContain("swiz stash retire <full-oid>")
  })

  test("continues blocking worktree-mutating stash commands", async () => {
    const result = await runShim("git stash push -u")

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("shared checkout")
  })

  test.each(["bad.txt", "bad file.txt"])("blocks staged home paths in %s", async (stagedFile) => {
    const result = await runShim("git commit -m 'test'", {
      stagedFile,
      matchesHome: true,
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("staged file content contains your absolute home directory")
    expect(result.stderr).toContain(stagedFile)
  })

  test("allows git commit when staged files use relative home paths", async () => {
    const result = await runShim("git commit -m 'test'", {
      stagedFile: "good.txt",
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("git:commit -m test")
  })
})
