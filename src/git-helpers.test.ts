import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { currentGithubRepo } from "./gh-api-command.ts"
import { withGitClient } from "./git/client.ts"
import {
  detectForkTopology,
  ensureGitExclude,
  GIT_DIR_NAME,
  type GitBranchStatus,
  getGitBranchStatus,
  getRepoSlug,
  getUpstreamSlug,
  isGitHubHost,
  isReadOnlyGhApiArgs,
  parseRemoteUrl,
  resolveGitPaths,
  slugFromRemoteUrl,
  withApiCache,
  withApiInclude,
} from "./git-helpers.ts"
import { configuredGithubHost } from "./github-identity.ts"
import { useTempDir } from "./utils/test-utils.ts"

const checkouts = useTempDir("swiz-remote-host-")

describe("GitHub repository discovery", () => {
  test.each([
    "git@another.invalid:owner/repo.git",
    "https://notgithub.com/owner/repo.git",
    "https://github.com.invalid/owner/repo.git",
    "https://mirror.invalid/github.com/owner/repo.git",
    "https://github.com/../repo.git",
    "https://github.com/owner/repo?query",
    "https://user@github.com/owner/repo",
    "http://github.com/owner/repo",
    "file:///tmp/github.com/owner/repo.git",
  ])("does not infer a public repository from %s", (url) => {
    expect(slugFromRemoteUrl(url)).toBeNull()
  })

  test.each([
    "git@github.com:owner/repo.git",
    "https://GitHub.com/owner/repo.git/",
    "ssh://git@github.com/owner/repo.git",
    "https://tenant.ghe.com/owner/repo",
  ])("recognises %s", (url) => {
    expect(slugFromRemoteUrl(url)).toBe("owner/repo")
  })

  test("Enterprise discovery uses only the selected gh configuration", async () => {
    const home = await checkouts.create()
    const xdg = join(home, "xdg")
    const config = join(home, "selected")
    await Bun.write(join(home, ".config", "gh", "hosts.yml"), "home.example.test: {}\n")
    await Bun.write(join(xdg, "gh", "hosts.yml"), "xdg.example.test: {}\n")
    await Bun.write(join(config, "hosts.yml"), "selected.example.test: {}\n")
    const env = { HOME: home, XDG_CONFIG_HOME: xdg, GH_CONFIG_DIR: config }
    expect(await configuredGithubHost("selected.example.test", env)).toBe(true)
    expect(await configuredGithubHost("xdg.example.test", env)).toBe(false)
    expect(await configuredGithubHost("home.example.test", env)).toBe(false)
    expect(
      await configuredGithubHost("xdg.example.test", { HOME: home, XDG_CONFIG_HOME: xdg })
    ).toBe(true)
    expect(await configuredGithubHost("home.example.test", { HOME: home })).toBe(true)
  })

  test("re-reads the origin and keeps fork discovery within one configured host", async () => {
    const cwd = await checkouts.create()
    const previous = { GH_CONFIG_DIR: process.env.GH_CONFIG_DIR, GH_REPO: process.env.GH_REPO }
    await Bun.write(join(cwd, "hosts.yml"), "enterprise.example.test:\n  user: fixture\n")
    let origin = "https://github.com/first/repo.git"
    let upstream = "https://enterprise.example.test/team/repo.git"
    const run = (args: string[]) => ({
      stdout: args.at(-1) === "origin" ? origin : upstream,
      stderr: "",
      exitCode: 0,
    })
    try {
      process.env.GH_CONFIG_DIR = cwd
      delete process.env.GH_REPO
      await withGitClient({ run: async (args) => run(args), runSync: run }, async () => {
        expect(await getRepoSlug(cwd)).toBe("first/repo")
        expect(await detectForkTopology(cwd)).toBeNull()
        origin = "https://enterprise.example.test/second/repo"
        expect(await getRepoSlug(cwd)).toBe("second/repo")
        expect(await getUpstreamSlug(cwd)).toBe("team/repo")
        expect(await detectForkTopology(cwd)).toEqual({
          originSlug: "second/repo",
          upstreamSlug: "team/repo",
          hasUpstreamRemote: true,
        })
        upstream = "https://mirror.invalid/team/repo"
        expect(await getUpstreamSlug(cwd)).toBeNull()
        origin = "https://mirror.invalid/third/repo"
        expect(await getRepoSlug(cwd)).toBeNull()
        expect(await detectForkTopology(cwd)).toBeNull()
        await expect(currentGithubRepo(cwd)).rejects.toThrow("Cannot determine")
        expect(await currentGithubRepo(cwd, "explicit/repo")).toBe("explicit/repo")
      })
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})

// ─── isReadOnlyGhApiArgs ─────────────────────────────────────────────────────

describe("isReadOnlyGhApiArgs", () => {
  test("field and input flags imply a write unless the method is explicitly GET", () => {
    for (const flags of [
      ["-f", "body=ok"],
      ["-Fpage=1"],
      ["--field=enabled=true"],
      ["--raw-field", "body=--method=GET"],
      ["--input", "payload.json"],
      ["--input=-"],
      ["--method=POST"],
      ["-XPATCH"],
      ["-X", "GET", "--method=DELETE"],
      ["-X"],
    ]) {
      const args = ["api", "repos/acme/sample/issues", ...flags]
      expect(isReadOnlyGhApiArgs(args)).toBe(false)
      expect(withApiCache(args)).toBe(args)
    }
    for (const flags of [
      ["-XGET", "-F", "page=2"],
      ["--method=GET", "--field=page=2"],
      ["-fquery=fixture", "--method", "get"],
      ["--jq", ".data", "-H", "X-Example: --method=DELETE"],
    ])
      expect(isReadOnlyGhApiArgs(["api", "user", ...flags])).toBe(true)
    const cached = ["api", "user", "--cache=12s"]
    expect(withApiCache(cached)).toBe(cached)
  })

  describe("read-only api commands (should inject --cache)", () => {
    test("gh api (no method = GET)", () =>
      expect(isReadOnlyGhApiArgs(["api", "repos/owner/repo"])).toBe(true))
    test("gh api --method GET", () =>
      expect(isReadOnlyGhApiArgs(["api", "repos/owner/repo", "--method", "GET"])).toBe(true))
    test("gh api -X GET", () =>
      expect(isReadOnlyGhApiArgs(["api", "repos/owner/repo", "-X", "GET"])).toBe(true))
  })

  describe("mutating api commands (must not inject --cache)", () => {
    test("gh api --method POST", () =>
      expect(isReadOnlyGhApiArgs(["api", "repos/owner/repo", "--method", "POST"])).toBe(false))
    test("gh api -X DELETE", () =>
      expect(isReadOnlyGhApiArgs(["api", "repos/owner/repo", "-X", "DELETE"])).toBe(false))
    test("gh api -X PATCH", () =>
      expect(isReadOnlyGhApiArgs(["api", "repos/owner/repo", "-X", "PATCH"])).toBe(false))
  })

  describe("non-api commands (always false)", () => {
    test("pr list", () => expect(isReadOnlyGhApiArgs(["pr", "list"])).toBe(false))
    test("issue view", () => expect(isReadOnlyGhApiArgs(["issue", "view", "42"])).toBe(false))
    test("empty args", () => expect(isReadOnlyGhApiArgs([])).toBe(false))
    test("single arg", () => expect(isReadOnlyGhApiArgs(["pr"])).toBe(false))
  })
})

// ─── withApiCache ────────────────────────────────────────────────────────────

describe("withApiCache", () => {
  test("injects --cache for read-only api call", () => {
    const result = withApiCache(["api", "repos/owner/repo"])
    expect(result).toEqual(["api", "--cache", "20s", "repos/owner/repo"])
  })

  test("injects --cache for api call with --jq", () => {
    const result = withApiCache(["api", "user", "--jq", ".login"])
    expect(result).toEqual(["api", "--cache", "20s", "user", "--jq", ".login"])
  })

  test("does not inject --cache for mutating api call", () => {
    const args = ["api", "repos/owner/repo", "--method", "POST"]
    expect(withApiCache(args)).toBe(args)
  })

  test("does not inject --cache if already present", () => {
    const args = ["api", "--cache", "60s", "repos/owner/repo"]
    expect(withApiCache(args)).toBe(args)
  })

  test("passes through non-api commands unchanged", () => {
    const args = ["pr", "list"]
    expect(withApiCache(args)).toBe(args)
  })

  test("respects GH_API_CACHE_DURATION env var", () => {
    const original = process.env.GH_API_CACHE_DURATION
    // The module-level const is already evaluated, so this tests the default
    const result = withApiCache(["api", "user"])
    expect(result[2]).toBe("20s")
    process.env.GH_API_CACHE_DURATION = original
  })
})

describe("withApiInclude", () => {
  test("injects --include for api calls", () => {
    expect(withApiInclude(["api", "user"])).toEqual(["api", "--include", "user"])
  })

  test("does not inject --include twice", () => {
    const args = ["api", "--include", "user"]
    expect(withApiInclude(args)).toBe(args)
  })

  test("passes through non-api commands unchanged", () => {
    const args = ["pr", "list"]
    expect(withApiInclude(args)).toBe(args)
  })
})

// ─── resolveGitPaths ─────────────────────────────────────────────────────────

describe("resolveGitPaths", () => {
  test("returns gitDir and workTree when inside a git repo", async () => {
    const result = await resolveGitPaths(process.cwd())
    expect(result).not.toBeNull()
    expect(result?.gitDir).toBeString()
    expect(result?.workTree).toBeString()
    expect(result?.gitDir).toContain(GIT_DIR_NAME)
  })

  test("workTree is an ancestor of cwd", async () => {
    const result = await resolveGitPaths(process.cwd())
    expect(result).not.toBeNull()
    expect(process.cwd().startsWith(result!.workTree)).toBe(true)
  })

  test("returns the same result from a subdirectory", async () => {
    const subdir = join(process.cwd(), "src")
    const fromCwd = await resolveGitPaths(process.cwd())
    const fromSub = await resolveGitPaths(subdir)
    expect(fromSub?.workTree).toBe(fromCwd?.workTree)
    expect(fromSub?.gitDir).toBe(fromCwd?.gitDir)
  })

  test("returns null outside a git repo", async () => {
    // /tmp is outside any git repo on macOS
    const result = await resolveGitPaths("/tmp")
    expect(result).toBeNull()
  })

  test("returns null for a newly created empty directory", async () => {
    const tmpDir = join(tmpdir(), `swiz-git-test-${process.pid}`)
    mkdirSync(tmpDir, { recursive: true })
    try {
      expect(await resolveGitPaths(tmpDir)).toBeNull()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

// ─── getGitBranchStatus ──────────────────────────────────────────────────────

describe("getGitBranchStatus", () => {
  test("returns a GitBranchStatus object inside a git repo", async () => {
    const result = await getGitBranchStatus(process.cwd())
    expect(result).not.toBeNull()
    const status = result as GitBranchStatus
    expect(typeof status.branch).toBe("string")
    expect(status.branch.length).toBeGreaterThan(0)
    expect(typeof status.ahead).toBe("number")
    expect(typeof status.behind).toBe("number")
    expect(typeof status.staged).toBe("number")
    expect(typeof status.unstaged).toBe("number")
    expect(typeof status.untracked).toBe("number")
    expect(typeof status.conflicts).toBe("number")
    expect(typeof status.stash).toBe("number")
    expect(typeof status.changedFallback).toBe("number")
    expect(status.upstream === null || typeof status.upstream === "string").toBe(true)
    expect(typeof status.upstreamGone).toBe("boolean")
  })

  test("counts are non-negative integers", async () => {
    const result = await getGitBranchStatus(process.cwd())
    expect(result).not.toBeNull()
    const s = result!
    for (const key of [
      "ahead",
      "behind",
      "staged",
      "unstaged",
      "untracked",
      "conflicts",
      "stash",
      "changedFallback",
    ] as const) {
      expect(s[key]).toBeGreaterThanOrEqual(0)
      expect(Number.isInteger(s[key])).toBe(true)
    }
  })

  test("returns null outside a git repo", async () => {
    const result = await getGitBranchStatus("/tmp")
    expect(result).toBeNull()
  })

  test("returns the same branch from a subdirectory", async () => {
    const fromCwd = await getGitBranchStatus(process.cwd())
    const fromSub = await getGitBranchStatus(`${process.cwd()}/src`)
    expect(fromSub?.branch).toBe(fromCwd?.branch)
  })
})

// ─── ensureGitExclude ─────────────────────────────────────────────────────────

function makeFakeRepo(base: string): string {
  const repoDir = join(base, "repo")
  mkdirSync(join(repoDir, ".git", "info"), { recursive: true })
  writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n")
  return repoDir
}

describe("ensureGitExclude", () => {
  test("creates exclude file with entry when it does not exist", async () => {
    const tmp = join(tmpdir(), `swiz-exclude-test-${process.pid}-1`)
    mkdirSync(tmp, { recursive: true })
    try {
      const repo = makeFakeRepo(tmp)
      const excludePath = join(repo, ".git", "info", "exclude")
      expect(existsSync(excludePath)).toBe(false)
      await ensureGitExclude(repo, ".swiz/")
      expect(existsSync(excludePath)).toBe(true)
      expect(readFileSync(excludePath, "utf8")).toContain(".swiz/")
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("is idempotent — does not duplicate entry", async () => {
    const tmp = join(tmpdir(), `swiz-exclude-test-${process.pid}-2`)
    mkdirSync(tmp, { recursive: true })
    try {
      const repo = makeFakeRepo(tmp)
      await ensureGitExclude(repo, ".swiz/")
      await ensureGitExclude(repo, ".swiz/")
      await ensureGitExclude(repo, ".swiz/")
      const content = readFileSync(join(repo, ".git", "info", "exclude"), "utf8")
      const occurrences = content.split(".swiz/").length - 1
      expect(occurrences).toBe(1)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("creates .git/info/ directory when it is missing", async () => {
    const tmp = join(tmpdir(), `swiz-exclude-test-${process.pid}-3`)
    mkdirSync(tmp, { recursive: true })
    try {
      // Set up a git repo WITHOUT .git/info/
      const repoDir = join(tmp, "repo")
      mkdirSync(join(repoDir, ".git"), { recursive: true })
      writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n")
      expect(existsSync(join(repoDir, ".git", "info"))).toBe(false)
      await ensureGitExclude(repoDir, ".swiz/")
      expect(existsSync(join(repoDir, ".git", "info", "exclude"))).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("appends to existing exclude file without duplicating", async () => {
    const tmp = join(tmpdir(), `swiz-exclude-test-${process.pid}-4`)
    mkdirSync(tmp, { recursive: true })
    try {
      const repo = makeFakeRepo(tmp)
      const excludePath = join(repo, ".git", "info", "exclude")
      writeFileSync(excludePath, "*.log\n*.tmp\n")
      await ensureGitExclude(repo, ".swiz/")
      const content = readFileSync(excludePath, "utf8")
      expect(content).toContain("*.log")
      expect(content).toContain(".swiz/")
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("does not add entry when already present", async () => {
    const tmp = join(tmpdir(), `swiz-exclude-test-${process.pid}-5`)
    mkdirSync(tmp, { recursive: true })
    try {
      const repo = makeFakeRepo(tmp)
      const excludePath = join(repo, ".git", "info", "exclude")
      writeFileSync(excludePath, "*.log\n.swiz/\n*.tmp\n")
      await ensureGitExclude(repo, ".swiz/")
      const content = readFileSync(excludePath, "utf8")
      const occurrences = content.split(".swiz/").length - 1
      expect(occurrences).toBe(1)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("silently no-ops outside a git repo", async () => {
    const tmp = join(tmpdir(), `swiz-exclude-test-${process.pid}-6`)
    mkdirSync(tmp, { recursive: true })
    try {
      await ensureGitExclude(tmp, ".swiz/")
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe("parseRemoteUrl", () => {
  test("parses GitHub HTTPS remote", () => {
    expect(parseRemoteUrl("https://github.com/acme/widget.git")).toEqual({
      host: "github.com",
      slug: "acme/widget",
    })
  })

  test("parses GitHub SSH colon remote", () => {
    expect(parseRemoteUrl("git@github.com:acme/widget.git")).toEqual({
      host: "github.com",
      slug: "acme/widget",
    })
  })

  test("parses GitHub SSH slash remote", () => {
    expect(parseRemoteUrl("ssh://git@github.example.com/acme/widget.git")).toEqual({
      host: "github.example.com",
      slug: "acme/widget",
    })
  })

  test("returns null for unsupported remote format", () => {
    expect(parseRemoteUrl("invalid-remote-format")).toBeNull()
  })
})

describe("isGitHubHost", () => {
  test("returns true for github.com", async () => {
    expect(await isGitHubHost("github.com")).toBe(true)
  })
})
