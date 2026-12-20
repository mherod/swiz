import { describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { gitAt } from "./git-worktree-state.ts"
import { useTempDir } from "./test-utils.ts"

const tmp = useTempDir("swiz-git-policy-")
const shim = resolve(import.meta.dir, "../../hooks/shim.sh")
const shells = ["/bin/bash", Bun.which("zsh")].filter((path): path is string => !!path)

// Only policy probes reach native Git. Capture the exact argv and exit of the final delegate.
const recorder = [
  'git() { printf "%s\\000" "$@"; return 37; }',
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

for (const shell of shells) {
  describe(`${shell} shared Git policy`, () => {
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
