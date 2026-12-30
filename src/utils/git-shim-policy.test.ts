import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { evaluatePretoolusePushChecksGate } from "../../hooks/pretooluse-push-checks-gate.ts"
import { executePushFlow } from "../commands/push-wait.ts"
import { resolveProjectIdentity } from "../project-identity.ts"
import { swizPushCooldownSentinelPath } from "../temp-paths.ts"
import { inspectOutgoingPush } from "./git-push-policy.ts"
import { gitAt } from "./git-worktree-state.ts"
import { acquireEnvLock, releaseEnvLockFn, useTempDir } from "./test-utils.ts"

const tmp = useTempDir("swiz-git-policy-")
const shim = resolve(import.meta.dir, "../../hooks/shim.sh")
const shells = ["/bin/bash", Bun.which("zsh")].filter((path): path is string => !!path)

// Only policy probes reach native Git. Capture the exact argv and exit of the final delegate.
const recorder = [
  'git() { printf "%s\\000" "$@"; return "${RESULT:-37}"; }',
  'source "$1" || exit 92',
  "shift",
  "_swiz_has_function _swiz_chain_git || exit 93",
  'git "$@"',
].join("\n")

async function fixture(shell: string, settings: Record<string, unknown> = {}) {
  const home = await tmp.create()
  const repo = join(home, "target checkout")
  await gitAt(home, "init", "-q", "-b", "main", repo)
  await gitAt(repo, "config", "user.name", "Taylor Reader")
  await gitAt(repo, "config", "user.email", "taylor@fixture.dev")
  await gitAt(repo, "config", "commit.gpgsign", "false")
  await Bun.write(
    join(repo, ".swiz/config.json"),
    JSON.stringify({
      defaultBranch: "main",
      trunkMode: true,
      collaborationMode: "solo",
      ...settings,
    })
  )
  await Bun.write(join(repo, "saved.txt"), "saved\n")
  await gitAt(repo, "add", "saved.txt")
  await gitAt(repo, "commit", "-qm", "test: local fixture")
  const run = async (args: string[], cwd = repo, env: Record<string, string> = {}) => {
    const p = Bun.spawn([shell, "-f", "-c", recorder, "swiz", shim, ...args], {
      cwd,
      env: {
        ...process.env,
        BASH_ENV: "",
        ZDOTDIR: home,
        HOME: home,
        TMPDIR: home,
        SWIZ_SHIM: "strict",
        SWIZ_NO_DAEMON: "1",
        SWIZ_BYPASS: "",
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, err, status] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ])
    return { args: out.split("\0").slice(0, -1), err, status }
  }
  const deny = async (args: string[], message: RegExp, cwd = repo) => {
    const r = await run(args, cwd)
    expect(r.status, JSON.stringify(r)).toBe(1)
    expect(r.args).toEqual([])
    expect(r.err).toMatch(message)
  }
  const pass = async (args: string[], cwd = repo) => {
    const r = await run(args, cwd)
    expect(r.status, r.err).toBe(37)
    expect(r.args).toEqual(args)
  }
  return { home, repo, run, deny, pass }
}

async function remoteFixture(shell: string, settings: Record<string, unknown> = {}) {
  const base = await fixture(shell, { ci: false, ...settings })
  const { home, repo } = base
  const bare = join(home, "remote.git")
  await gitAt(home, "init", "--bare", "-q", bare)
  await gitAt(repo, "remote", "add", "origin", bare)
  const push = (branch = "main") =>
    executePushFlow({
      remote: "origin",
      branch,
      cwd: repo,
      cooldownTimeout: 1,
      ciTimeout: 1,
      waitForCi: true,
    })
  const save = async (text: string, subject = "test: outgoing", name = "saved.txt") => {
    await Bun.write(join(repo, name), text)
    await gitAt(repo, "add", "--", name)
    await gitAt(repo, "commit", "-qm", subject)
  }
  return { ...base, bare, push, save }
}

for (const shell of shells) {
  describe(`${shell} shared Git policy`, () => {
    test("checks the actual outgoing ref and skips deletion-only pushes", async () => {
      const { repo, deny, pass, save } = await remoteFixture(shell)
      await gitAt(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
      await save("temporary", "fixup! local work")
      await gitAt(repo, "update-ref", "refs/remotes/other/main", "HEAD")
      await gitAt(repo, "config", "branch.main.remote", "other")
      await gitAt(repo, "config", "branch.main.merge", "refs/heads/main")
      await deny(["push", "origin", "main"], /temporary subjects/)
      await deny(["push", "origin", "HEAD:refs/heads/new"], /temporary subjects/)
      await pass(["push", "origin", ":obsolete"])
      await pass(["push", "origin", "HEAD~1:main"])
      await deny(["push", "other", "HEAD~1:main"], /Remote is ahead/)
    }, 30000)
    test("arms a repository cooldown only after a successful non-dry push", async () => {
      const { repo, home, run, deny, pass } = await remoteFixture(shell)
      const args = ["push", "origin", "main"]
      await Bun.write(join(home, ".swiz/settings.json"), JSON.stringify({ pushCooldownMinutes: 2 }))
      const { repoKey } = await resolveProjectIdentity(repo)
      const sentinel = join(home, swizPushCooldownSentinelPath(repoKey).split("/").at(-1)!)
      await pass(args)
      expect(await Bun.file(sentinel).exists()).toBe(false)
      expect((await run([...args, "--dry-run"], repo, { RESULT: "0" })).status).toBe(0)
      expect(await Bun.file(sentinel).exists()).toBe(false)
      expect((await run(args, repo, { RESULT: "0" })).status).toBe(0)
      await deny(args, /cooldown active/)
      await Bun.write(sentinel, String(Date.now() - 75000))
      await deny(args, /cooldown active/)
      await Bun.write(join(home, ".swiz/settings.json"), JSON.stringify({ pushCooldownMinutes: 0 }))
      await pass(args)
      await Bun.write(sentinel, String(Date.now()))
      await deny(args, /cooldown active/)
    }, 30000)
    test("protects staged removals across pathspecs, nested directories and -C", async () => {
      const { home, repo, deny, pass } = await fixture(shell)
      await Bun.write(join(repo, "folder", "--draft note"), "staged")
      await Bun.write(join(repo, "folder", "aaa"), "unstaged")
      await gitAt(repo, "add", "--", "folder/--draft note")
      await deny(["rm", "--cached", "folder/--draft note"], /staged in the index/)
      await deny(["rm", "-rf", "folder"], /staged in the index/)
      await deny(
        ["-C", "target checkout", "-C", "folder", "rm", "--", "--draft note"],
        /staged in the index/,
        home
      )
      await pass(["rm", "--", "saved.txt"])
      await pass(["add", "--", "--trailer", "saved.txt"])
    })
    test("restore recovery keeps the original in place (#1056)", async () => {
      const { repo, run, pass } = await fixture(shell)
      const result = await run(["restore", "--", "saved.txt"])
      expect(result.status).toBe(1)
      expect(result.args).toEqual([])
      expect(result.err).toContain("Keep the original in place")
      expect(result.err).toContain("can still be refused")
      expect(result.err).not.toMatch(/trash/i)
      expect(result.err).toContain("`git diff HEAD`")
      await pass(["diff", "HEAD"])
      expect(await Bun.file(join(repo, "saved.txt")).text()).toBe("saved\n")
    })
    test("allows index-only restore and protects working files including quoted wildcards", async () => {
      const { repo, deny, pass } = await fixture(shell)
      await Bun.write(join(repo, "empty.txt"), "")
      await deny(["restore", "--", "*.txt"], /git restore/)
      await deny(["restore", "--", ":(glob)*.txt"], /git restore/)
      await deny(["restore", "-SW", "saved.txt"], /git restore/)
      await deny(["restore", "--pathspec-from-file=paths"], /git restore/)
      for (const args of [
        ["-S", "saved.txt"],
        ["--staged", "--", "saved.txt"],
        ["empty.txt"],
        ["missing.txt"],
      ])
        await pass(["restore", ...args])
    })
    test("rejects implicit tracking and grouped branch flags but keeps branch recovery available", async () => {
      const { repo, home, deny, pass } = await fixture(shell)
      await gitAt(repo, "update-ref", "refs/remotes/origin/winter", "HEAD")
      for (const args of [
        ["switch", "winter"],
        ["switch", "-t", "origin/winter"],
        ["checkout", "--track", "origin/winter"],
        ["checkout", "-qb", "new"],
        ["switch", "-qc", "new"],
      ]) {
        await deny(["-C", repo, ...args], /Trunk mode/, home)
      }
      await pass(["switch", "main"])
      await pass(["switch", "--no-guess", "winter"])
      await pass(["branch", "--list"])
    })
    test("protects the integration base outside trunk projects", async () => {
      const { repo, deny, pass } = await fixture(shell, { trunkMode: false })
      await gitAt(repo, "update-ref", "refs/remotes/origin/develop", "HEAD")
      await deny(["fetch", "origin", "main"], /integration base/)
      await deny(["checkout", "-b", "proposed", "main"], /integration base/)
      await pass(["switch", "main"])
    })
    test("rejects per-command identity changes, disabled signing and prohibited attribution", async () => {
      const { repo, deny, pass } = await fixture(shell)
      await deny(["-c", "user.name=Other", "commit", "-m", "subject"], /user.name/)
      await deny(["commit", "--no-gpg-sign", "-m", "subject"], /signing/i)
      await deny(["commit", "--trailer", "Note: retained", "-m", "subject"], /trailer/)
      await deny(["commit", "-m", "Generated with\nClaude Code"], /AI-generation/)
      await deny(["commit", "-m", "Generated with", "-m", "Claude Code"], /AI-generation/)
      await Bun.write(join(repo, "message"), "subject\n\nAssisted-By: a bot\n")
      await deny(["commit", "--file=message"], /attribution/i)
      await pass(["commit", "-m", "subject", "--", "--trailer"])
    })
    test("validates the staged snapshot from below the project root", async () => {
      const { repo, home, deny } = await fixture(shell)
      const sub = join(repo, "sub")
      await mkdir(sub)
      const file = join(repo, "new file.ts")
      for (const [content, reason] of [
        [`${home}/x`, /home directory/],
        ["<<<<<<< HEAD", /conflict marker/i],
        ['test.only("demo", () => {})', /focused test/i],
      ] as const) {
        await Bun.write(file, content)
        await gitAt(repo, "add", "--", "new file.ts")
        await deny(["commit", "-m", "subject"], reason, sub)
      }
    })
  })
}

describe("outgoing history", () => {
  // These checks run in-process, so keep the developer's own size limits out of them.
  const originalHome = process.env.HOME
  beforeEach(async () => {
    await acquireEnvLock()
    process.env.HOME = await tmp.create()
  })
  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    releaseEnvLockFn()
  })
  test("blocks a temporary commit without a transcript or upstream", async () => {
    const { repo, push, bare, save } = await remoteFixture("/bin/bash")
    await save("unfinished", "WIP: private")
    const result = await evaluatePretoolusePushChecksGate({
      tool_name: "Bash",
      cwd: repo,
      tool_input: { command: "git push origin main" },
    })
    expect(JSON.stringify(result)).toContain("temporary subjects")
    await expect(push()).rejects.toThrow(/temporary subjects/)
    expect(await gitAt(bare, "for-each-ref", "refs/heads")).toBe("")
  })
  test("checks every ref, including branches outside the current checkout", async () => {
    const { repo, save } = await remoteFixture("/bin/bash")
    await gitAt(repo, "update-ref", "refs/heads/ready", "HEAD")
    await save("in progress", "WIP: other work")
    const clean = await inspectOutgoingPush(repo, ["origin", "ready"])
    expect(clean.denial).toBeUndefined()
    for (const args of [
      ["origin", "ready", "main"],
      ["--all", "origin"],
      ["origin", "refs/heads/*:refs/heads/topics/*"],
    ]) {
      expect((await inspectOutgoingPush(repo, args)).denial).toContain("temporary subjects")
    }
  })
  test("does not expose a secret removed before the tip", async () => {
    const { repo, save, push, bare } = await remoteFixture("/bin/bash")
    const token = ["gh", "p", "_", "x".repeat(36)].join("")
    await save(token)
    await save("saved\n")
    const result = await inspectOutgoingPush(repo, ["origin", "main"])
    expect(result.denial).toContain("Potential secret")
    expect(result.denial).not.toContain(token)
    await expect(push()).rejects.toThrow(/Potential secret/)
    expect(await gitAt(bare, "for-each-ref", "refs/heads")).toBe("")
  })
  test("shows an advisory on CLI output and delivers a file below the blocking limit", async () => {
    const { save, push, bare } = await remoteFixture("/bin/bash")
    await save("x".repeat(501 * 1024), "test: warning threshold", "report.txt")
    const output = spyOn(console, "log")
    try {
      const result = await push()
      expect(output).toHaveBeenCalledWith(expect.stringMatching(/Large file advisory.*report\.txt/))
      expect((await gitAt(bare, "rev-parse", "refs/heads/main")).trim()).toBe(result.commitSha)
    } finally {
      output.mockRestore()
    }
  })
  test("checks intermediate blob sizes and path allowances on a first push", async () => {
    const { repo, save, push, bare } = await remoteFixture("/bin/bash")
    const name = "assets/large file.bin"
    await save("x".repeat(5120 * 1024), "test: add generated file", name)
    await save("short", "test: shorten", name)
    await expect(push()).rejects.toThrow(/block threshold/)
    expect(await gitAt(bare, "for-each-ref", "refs/heads")).toBe("")
    const allowed = await inspectOutgoingPush(repo, ["origin", "main"], {
      allowedPaths: ["assets/**"],
    })
    expect(allowed.denial).toBeUndefined()
    expect(allowed.warnings).toEqual([])
  })
  test("push-wait verifies the source ref even when HEAD points to another commit", async () => {
    const { repo, push, bare, save } = await remoteFixture("/bin/bash")
    const expected = (await gitAt(repo, "rev-parse", "HEAD")).trim()
    await save("not part of this push", "WIP: other branch")
    const result = await push("HEAD~1:refs/heads/ready")
    expect(result.commitSha).toBe(expected)
    expect((await gitAt(bare, "rev-parse", "refs/heads/ready")).trim()).toBe(expected)
  })
})
