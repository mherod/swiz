import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { recordGhIncident, setGhCallWindowForTests } from "../src/gh-call-window.ts"
import { observeGhResult } from "../src/gh-response.ts"
import * as gitHelpers from "../src/git-helpers.ts"
import { GithubTimeoutError } from "../src/github-incident.ts"
import type { RepositoryCapability } from "../src/repository-capability.ts"
import { runSwizHook } from "../src/SwizHook.ts"
import { hookOutputSchema } from "../src/schemas.ts"
import { withSandboxHome } from "../src/utils/test-utils.ts"
import healthSnapshot, {
  evaluateSessionstartHealthSnapshot,
} from "./sessionstart-health-snapshot.ts"

function repositoryCapability(isRepo: boolean): RepositoryCapability {
  return {
    canonicalRoot: "/repo",
    repoKey: "session-health-test",
    isRepo,
    repoSlug: isRepo ? "mherod/swiz" : null,
    hasGhCli: true,
    resolvedAt: Date.now(),
  }
}

describe("sessionstart-health-snapshot repository capability", () => {
  test("matches standalone non-repository behavior without enriched fallback", async () => {
    let enrichedFallbackCalls = 0
    let standaloneFallbackCalls = 0

    const enriched = await evaluateSessionstartHealthSnapshot(
      {
        cwd: "/repo",
        _repositoryCapability: repositoryCapability(false),
      },
      () => {
        enrichedFallbackCalls++
        return Promise.resolve(true)
      }
    )
    const standalone = await evaluateSessionstartHealthSnapshot({ cwd: "/repo" }, () => {
      standaloneFallbackCalls++
      return Promise.resolve(false)
    })

    expect(enriched).toEqual(standalone)
    expect(enrichedFallbackCalls).toBe(0)
    expect(standaloneFallbackCalls).toBe(1)
  })
})

describe("session health during GitHub incidents", () => {
  beforeEach(() => setGhCallWindowForTests(":memory:"))
  afterEach(() => setGhCallWindowForTests())

  test.each(["first 503", "timeout", "cooldown"])(
    "preserves local Git status during %s",
    async (incident) => {
      using remote = spyOn(gitHelpers, "isGitHubRemote").mockResolvedValue(true)
      using git = spyOn(gitHelpers, "git").mockImplementation((args) =>
        Promise.resolve(args[0] === "branch" ? "main" : "")
      )
      using ahead = spyOn(gitHelpers, "getUnpushedCommitCount").mockResolvedValue(2)
      using cli = spyOn(gitHelpers, "hasGhCli").mockReturnValue(true)
      using query = spyOn(gitHelpers, "ghJsonViaDaemon").mockImplementation(() => {
        if (incident === "timeout") throw new GithubTimeoutError("GitHub timed out")
        observeGhResult({ exitCode: 1, stdout: "", stderr: "HTTP 503: Service Unavailable" })
        return Promise.resolve(null)
      })
      if (incident === "cooldown") recordGhIncident("HTTP 429", true)
      const output = hookOutputSchema.parse(
        await withSandboxHome(() =>
          runSwizHook(
            healthSnapshot,
            { cwd: "/repo", _repositoryCapability: repositoryCapability(true) },
            {}
          )
        )
      )
      expect(output.hookSpecificOutput?.additionalContext).toContain(
        "Git: branch=main, uncommitted=0, unpushed=2."
      )
      expect(output.hookSpecificOutput?.additionalContext).not.toContain("CI (")
      if (incident === "cooldown") expect(query).not.toHaveBeenCalled()
      else expect(query).toHaveBeenCalled()
      expect(remote).toHaveBeenCalled()
      expect(git).toHaveBeenCalled()
      expect(ahead).toHaveBeenCalled()
      expect(cli).toHaveBeenCalledTimes(incident === "cooldown" ? 0 : 1)
    }
  )
})
