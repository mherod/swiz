import { describe, expect, test } from "bun:test"
import { withGitClient } from "./git/client.ts"
import { MockGitClient } from "./git/mock-client.ts"
import { checkCreatedCommitIdentity, checkGitIdentity } from "./git-identity.ts"
import type { IdentityRunner } from "./github-identity.ts"
import type { RepositoryCapability } from "./repository-capability.ts"

function repositoryCapability(isRepo: boolean): RepositoryCapability {
  return {
    canonicalRoot: "/repo",
    repoKey: "git-identity-test",
    isRepo,
    repoSlug: isRepo ? "mherod/swiz" : null,
    hasGhCli: true,
    resolvedAt: Date.now(),
  }
}

describe("git-identity repository capability", () => {
  test("trusts enriched non-repository membership without fallback", async () => {
    let fallbackCalls = 0
    const result = await checkGitIdentity(
      "/repo",
      { _repositoryCapability: repositoryCapability(false) },
      () => {
        fallbackCalls++
        return Promise.resolve(true)
      }
    )

    expect(result).toEqual({
      ok: true,
      isGitRepo: false,
      identity: { name: "", email: "" },
      problems: [],
    })
    expect(fallbackCalls).toBe(0)
  })

  test("retains the standalone non-repository fallback", async () => {
    let fallbackCalls = 0
    const result = await checkGitIdentity("/repo", {}, () => {
      fallbackCalls++
      return Promise.resolve(false)
    })

    expect(result.isGitRepo).toBe(false)
    expect(fallbackCalls).toBe(1)
  })

  test("reads identity without probing membership when enrichment says repository", async () => {
    const git = new MockGitClient((args) => {
      const command = args.join("\0")
      if (command === "config\0--get\0user.name") return "Matthew Herod"
      if (command === "config\0--get\0user.email") return "matthew@openai.com"
      return { exitCode: 1 }
    })

    const result = await withGitClient(git, () =>
      checkGitIdentity("/repo", { _repositoryCapability: repositoryCapability(true) }, () =>
        Promise.reject(new Error("fallback should not run"))
      )
    )

    expect(result.ok).toBe(true)
    expect(git.calls.map((call) => call.args)).not.toContainEqual(["rev-parse", "--git-dir"])
  })
})

describe("git-identity unreadable config", () => {
  test("reports missing identity when git answers that the keys are unset", async () => {
    const git = new MockGitClient(() => ({ exitCode: 1 }))

    const result = await withGitClient(git, () =>
      checkGitIdentity("/repo", { _repositoryCapability: repositoryCapability(true) })
    )

    expect(result.readable).toBe(true)
    expect(result.ok).toBe(false)
    expect(result.problems).toEqual([
      "git config user.name is missing",
      "git config user.email is missing",
    ])
  })

  test("stays inconclusive when git cannot run at all", async () => {
    // Exit 128 is what an unusable or non-repository cwd produces — the daemon-context failure
    // that previously surfaced as "user.name is missing" and blocked commits.
    const git = new MockGitClient(() => ({ exitCode: 128 }))

    const result = await withGitClient(git, () =>
      checkGitIdentity("/repo", { _repositoryCapability: repositoryCapability(true) })
    )

    expect(result.readable).toBe(false)
    expect(result.ok).toBe(true)
    expect(result.problems).toEqual([])
  })

  test("stays inconclusive when the git invocation throws", async () => {
    const git = new MockGitClient(() => {
      throw new Error("spawn failed")
    })

    const result = await withGitClient(git, () =>
      checkGitIdentity("/repo", { _repositoryCapability: repositoryCapability(true) })
    )

    expect(result.readable).toBe(false)
    expect(result.ok).toBe(true)
  })

  test("stays inconclusive when only one of the two lookups fails", async () => {
    const git = new MockGitClient((args) => {
      if (args.join("\0") === "config\0--get\0user.name") return "Matthew Herod"
      return { exitCode: 128 }
    })

    const result = await withGitClient(git, () =>
      checkGitIdentity("/repo", { _repositoryCapability: repositoryCapability(true) })
    )

    expect(result.readable).toBe(false)
    expect(result.ok).toBe(true)
  })
})

describe("created commit identity", () => {
  const options = {
    cwd: "/base",
    gitArgs: ["-C", "/work", "-c", "user.name=Work Person"],
    env: { GIT_COMMITTER_EMAIL: "person@company.dev" },
  }
  const sha = "a".repeat(40)
  test("checks the exact SHA with the command's identity and directory overrides", async () => {
    const calls: string[][] = []
    const run: IdentityRunner = async (args, context) => {
      calls.push(args)
      expect(context.env.GIT_COMMITTER_EMAIL).toBe(options.env.GIT_COMMITTER_EMAIL)
      const stdout = args.includes("var")
        ? "Work Person <person@company.dev> 1700000000 +0000"
        : "Work Person\0person@company.dev\0Work Person\0person@company.dev"
      return { stdout, stderr: "", exitCode: 0, timedOut: false }
    }
    expect((await checkCreatedCommitIdentity(options, sha, false, run)).ok).toBe(true)
    expect(calls.every((args) => args.slice(1, 5).join("|") === options.gitArgs.join("|"))).toBe(
      true
    )
    expect(calls.find((args) => args.includes("log"))?.at(-1)).toBe(sha)
  })
  test("preserves explicit authors while still rejecting a mismatched committer", async () => {
    const run: IdentityRunner = async (args) => ({
      stdout: args.includes("var")
        ? "Work Person <person@company.dev> 1700000000 +0000"
        : "Original Author\0author@company.dev\0Wrong Person\0wrong@company.dev",
      stderr: "",
      exitCode: 0,
      timedOut: false,
    })
    const result = await checkCreatedCommitIdentity(options, sha, true, run)
    expect(result.ok).toBe(false)
    expect(result.problems).toEqual([
      "Commit committer does not match the command's effective Git identity",
    ])
  })
})
