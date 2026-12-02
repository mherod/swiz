import { afterEach, describe, expect, spyOn, test } from "bun:test"
import pretool from "../hooks/pretooluse-github-identity.ts"
import { identityRecovery } from "./github-hook-identity.ts"
import { githubIdentities, identityCommandOutput } from "./github-identity.ts"
import {
  identityTimingSummary,
  timeIdentityCommand,
  withIdentityTiming,
} from "./github-identity-timing.ts"

const success = { stdout: "private output", stderr: "", exitCode: 0, timedOut: false }
const restores: Array<() => void> = []
afterEach(() => {
  for (const restore of restores.splice(0)) restore()
})

describe("identity timing diagnostics", () => {
  test("leaves command results unchanged outside verification", async () => {
    const result = await timeIdentityCommand(["git", "config"], async (onSpawn) => {
      expect(onSpawn).toBeUndefined()
      return success
    })
    expect(result).toBe(success)
    expect(identityTimingSummary()).toBe("")
  })

  test("distinguishes earlier cost from a final read that never started", async () => {
    let now = 0
    const clock = spyOn(performance, "now").mockImplementation(() => now)
    restores.push(() => clock.mockRestore())
    const message = await withIdentityTiming(async () => {
      await timeIdentityCommand(["gh", "api", "user"], async (spawn) => {
        now = 20
        spawn?.()
        now = 6500
        return success
      })
      const result = await timeIdentityCommand(
        ["git", "config", "--get", "extensions.worktreeConfig"],
        async () => ({ ...success, exitCode: null, aborted: true })
      )
      try {
        identityCommandOutput(result, "Read extensions.worktreeConfig")
        throw new Error("Expected verification failure")
      } catch (error) {
        return identityRecovery(error as Error)
      }
    })
    expect(message).toContain("Read extensions.worktreeConfig failed (time limit)")
    expect(message).toContain("gh API identity at +0ms took 6500ms (spawn 20ms, ok)")
    expect(message).toContain(
      "git config extensions.worktreeConfig at +6500ms took 0ms (spawn not started, aborted)"
    )
    expect(message).toContain("maximum event-loop lag 6450ms")
    expect(message).toContain("Authentication/signing has not been verified")
    expect(identityTimingSummary()).toBe("")
  })

  test("never includes arbitrary arguments or command outputs", async () => {
    const summary = await withIdentityTiming(async () => {
      await timeIdentityCommand(
        ["/private/secret/program", "--passphrase", "private-secret"],
        async () => success
      )
      await timeIdentityCommand(
        ["git", "-c", "credential.secret=private-secret", "config", "private-secret"],
        async () => success
      )
      return identityTimingSummary()
    })
    expect(summary).toContain("signing program")
    expect(summary).toContain("git config credentials")
    expect(summary).not.toContain("private")
    expect(summary).not.toContain("passphrase")
  })

  test("isolates overlapping verification requests", async () => {
    const [first, second] = await Promise.all([
      withIdentityTiming(async () => {
        await timeIdentityCommand(["git", "config", "user.signingkey"], async () => {
          await Bun.sleep(10)
          return success
        })
        return identityTimingSummary()
      }),
      withIdentityTiming(async () => {
        await timeIdentityCommand(["gh", "api", "user/emails"], async () => success)
        return identityTimingSummary()
      }),
    ])
    expect(first).toContain("user.signingkey")
    expect(first).not.toContain("gh API emails")
    expect(second).toContain("gh API emails")
    expect(second).not.toContain("user.signingkey")
  })

  test("keeps diagnostics bounded across long command sequences", async () => {
    const summary = await withIdentityTiming(async () => {
      for (let index = 0; index < 200; index++)
        await timeIdentityCommand(["git", "config", "commit.gpgsign"], async () => success)
      return identityTimingSummary()
    })
    expect(summary.match(/git config/g)?.length).toBeLessThanOrEqual(7)
    expect(summary.length).toBeLessThan(1200)
  })

  test("keeps a real hook identity failure denied with timing guidance", async () => {
    const resolver = spyOn(githubIdentities, "resolve").mockRejectedValueOnce(
      new Error("Identity fixture rejected")
    )
    restores.push(() => resolver.mockRestore())
    const result = await pretool.run({
      tool_name: "Bash",
      cwd: process.cwd(),
      tool_input: { command: "swiz gh api user" },
    })
    if (!("hookSpecificOutput" in result)) throw new Error("Expected a hook decision")
    expect(result.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(result.hookSpecificOutput?.permissionDecisionReason).toContain(
      "Identity fixture rejected"
    )
    expect(result.hookSpecificOutput?.permissionDecisionReason).toContain("Identity timing:")
  })
})
