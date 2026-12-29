import { describe, expect, test } from "bun:test"
import type { GuardianReviewContext } from "../src/guardian-review.ts"
import { getHookSpecificOutput } from "../src/utils/hook-specific-output.ts"
import {
  evaluateGuardianAwareness,
  gitAddAvoidanceMessage,
} from "./pretooluse-guardian-awareness.ts"

async function evaluate(
  priorSandboxAttempt?: GuardianReviewContext["priorSandboxAttempt"],
  command = "git push origin main",
  recentGitAddGuardianDenialCount = 0,
  gitSandboxEnforcement?: boolean
) {
  return await evaluateGuardianAwareness({
    tool_name: "Bash",
    tool_input: { command },
    _effectiveSettings: { gitSandboxEnforcement },
    ...(priorSandboxAttempt
      ? {
          _guardianReview: {
            requested: true,
            source: "codex-transcript",
            priorSandboxAttempt,
            recentGitAddGuardianDenialCount,
          },
        }
      : {}),
  })
}

describe("pretooluse-guardian-awareness", () => {
  test("allows ordinary sandboxed commands silently", async () => {
    const specific = getHookSpecificOutput(await evaluate())
    expect(specific?.permissionDecision).toBe("allow")
    expect(specific?.permissionDecisionReason).toBe("")
  })

  test("blocks proactive escalation and requests a sandboxed attempt", async () => {
    const output = await evaluate("not-attempted")
    const specific = getHookSpecificOutput(output)
    expect(specific?.permissionDecision).toBe("deny")
    expect(specific?.permissionDecisionReason).toContain("has not been attempted")
    expect(specific?.permissionDecisionReason).toContain("Retry without `sandbox_permissions")
  })

  test("blocks escalation after the sandboxed operation already succeeded", async () => {
    const specific = getHookSpecificOutput(await evaluate("succeeded"))
    expect(specific?.permissionDecision).toBe("deny")
    expect(specific?.permissionDecisionReason).toContain("already completed successfully")
    expect(specific?.permissionDecisionReason).toContain("incidental warning")
    expect(specific?.permissionDecisionReason).not.toContain("Retry without")
  })

  test("allows narrowly scoped escalation after a proven sandbox restriction", async () => {
    const specific = getHookSpecificOutput(await evaluate("permission-failed"))
    expect(specific?.permissionDecision).toBe("allow")
    expect(specific?.permissionDecisionReason).toContain("confirmed sandbox restriction")
    expect(specific?.additionalContext).toContain("narrowly scoped")
  })

  test("defers incomplete yielded-attempt evidence to normal approval review", async () => {
    const specific = getHookSpecificOutput(await evaluate("unknown", "sh delivery.sh commit stage"))
    expect(specific?.permissionDecision).toBeUndefined()
    expect(specific?.additionalContext).toContain("separate continuation call")
    expect(specific?.additionalContext).toContain("Compaction and bounded history scans")
    expect(specific?.additionalContext).toContain("Wait for any still-running attempt")
    expect(specific?.additionalContext).toContain("Normal approval review must decide access")
    expect(specific?.additionalContext).toContain("neither grants permission")
    expect(specific?.additionalContext).toContain("nor overrides a denied approval")
  })

  test("steers sandbox-blocked git add away from escalation", async () => {
    const specific = getHookSpecificOutput(
      await evaluate("permission-failed", "git add -- src/guardian-review.ts")
    )
    expect(specific?.permissionDecision).toBe("deny")
    expect(specific?.permissionDecisionReason).toContain("Guardian denial 1 of at most 3")
    expect(specific?.permissionDecisionReason).toContain("Retry permitted by guard")
    expect(specific?.permissionDecisionReason).toContain("you may retry")
    expect(specific?.permissionDecisionReason).toContain("count does not expire")
    expect(specific?.permissionDecisionReason).not.toContain("in the last minute")
    expect(specific?.permissionDecisionReason).toContain("missing-cwd")
    expect(specific?.permissionDecisionReason).not.toContain("git commit -a")
  })

  test("allows the retry after three unresolved git add guardian denials", async () => {
    const specific = getHookSpecificOutput(
      await evaluate("permission-failed", "git add -- src/guardian-review.ts", 3)
    )
    expect(specific?.permissionDecision).toBe("allow")
    expect(specific?.permissionDecisionReason).toContain("retry allowance reached")
    expect(specific?.additionalContext).toContain("three guardian denials")
    expect(specific?.additionalContext).toContain("without a successful attempt")
    expect(specific?.additionalContext).toContain("retry is permitted")
  })

  test("does not treat an ordinary command failure as proof escalation is needed", async () => {
    const specific = getHookSpecificOutput(await evaluate("failed"))
    expect(specific?.permissionDecision).toBe("deny")
    expect(specific?.permissionDecisionReason).toContain("did not establish a sandbox restriction")
  })
})

describe("git-sandbox-enforcement setting", () => {
  test.each(["not-attempted", "succeeded", "failed", "unknown", "permission-failed"] as const)(
    "skips Git retry enforcement when disabled with %s evidence",
    async (evidence) => {
      const specific = getHookSpecificOutput(
        await evaluate(evidence, "git add -- src/app.ts", 0, false)
      )
      expect(specific?.permissionDecision).toBe("allow")
      expect(specific?.permissionDecisionReason).toBe("")
      expect(specific?.additionalContext).toBeUndefined()
    }
  )

  test.each([
    "git push origin main",
    "git -C '/repo with spaces' fetch origin",
    "git -c credential.helper= fetch origin",
    "git fetch origin && git rev-parse HEAD origin/main",
    "git status --short; git add -- src/app.ts",
    "git branch -d -- topic",
  ])("disables Git checks and advice for %s", async (command) => {
    const output = await evaluateGuardianAwareness({
      _agent: "codex",
      tool_name: "Bash",
      tool_input: { command },
      _effectiveSettings: { gitSandboxEnforcement: false },
    })
    expect(getHookSpecificOutput(output)?.additionalContext).toBeUndefined()
    expect(
      getHookSpecificOutput(await evaluate("not-attempted", command, 0, false))?.permissionDecision
    ).toBe("allow")
  })

  test.each([
    "bun install",
    "git fetch origin && bun install",
    "bun install; git add -- src/app.ts",
    "git diff | tee changes.patch",
    "git add -- $(bun run paths.ts)",
    "git show HEAD > snapshot.txt",
    "printf '%s' 'git push origin main'",
  ])("preserves general escalation checks for %s", async (command) => {
    const specific = getHookSpecificOutput(await evaluate("not-attempted", command, 0, false))
    expect(specific?.permissionDecision).toBe("deny")
    expect(specific?.permissionDecisionReason).toContain("has not been attempted")
  })

  test("suppresses Git advice but retains general recovery context for mixed commands", async () => {
    const specific = getHookSpecificOutput(
      await evaluate("permission-failed", "git add -- src/app.ts && bun install", 0, false)
    )
    expect(specific?.permissionDecision).toBe("allow")
    expect(specific?.additionalContext).toContain("narrowly scoped")
    expect(specific?.additionalContext).not.toContain("Codex Git sandbox guidance")
  })

  test("explicitly enabling restores Git retry enforcement", async () => {
    const specific = getHookSpecificOutput(
      await evaluate("not-attempted", "git push origin main", 0, true)
    )
    expect(specific?.permissionDecision).toBe("deny")
  })
})

describe("Codex Git sandbox context", () => {
  async function advise(command: string, agent = "codex") {
    return getHookSpecificOutput(
      await evaluateGuardianAwareness({
        _agent: agent,
        tool_name: "Bash",
        tool_input: { command },
      })
    )
  }

  test.each([
    "git fetch origin && git rev-parse HEAD origin/main",
    "git status --short; git fetch origin",
    "git fetch origin\ngit log -1",
    "git -C '/repo with spaces' fetch origin",
    "git -c credential.helper= fetch origin",
    "git add -- README.md && git diff --cached",
  ])("adds context without granting permission: %s", async (command) => {
    const specific = await advise(command)
    expect(specific?.permissionDecision).toBeUndefined()
    expect(specific?.additionalContext).toContain(".git/FETCH_HEAD")
    expect(specific?.additionalContext).toContain("separate tool calls")
    expect(specific?.additionalContext).toContain("workdir")
    expect(specific?.additionalContext).toContain("Preserve required Git options")
    expect(specific?.additionalContext).toContain("does not override a denied approval")
  })

  test.each([
    "git fetch origin",
    "git status --short && git rev-parse HEAD",
    "git log --format='fetch && push'",
    "printf '%s' 'git fetch origin && git rev-parse HEAD'",
    "rg 'git fetch origin' README.md",
    "git fetch 'remote;name'",
  ])("keeps ordinary calls and quoted command text quiet: %s", async (command) => {
    expect((await advise(command))?.additionalContext).toBeUndefined()
  })

  test("keeps Codex-specific advice out of other agents", async () => {
    const command = "git fetch origin && git rev-parse HEAD"
    expect((await advise(command, "claude"))?.additionalContext).toBeUndefined()
  })

  test.each([
    "git worktree list --porcelain && git rev-parse HEAD",
    "git -C '/repo with spaces' worktree prune --dry-run --verbose --expire now",
    "git worktree prune -n && git status --short",
    "git branch --list -- '-d'",
    "git branch --format='%(refname:short) -D'",
    "git -C '/repo with spaces' branch --format -d",
    "printf '%s' 'git branch -D topic'",
  ])("keeps ref inventory read-only: %s", async (command) => {
    expect((await advise(command))?.additionalContext).toBeUndefined()
  })

  test.each([
    "git worktree prune --expire now && git worktree list",
    "git worktree prune --dry-run --no-dry-run && git worktree list",
  ])("retains write guidance for a real worktree prune: %s", async (command) => {
    const context = (await advise(command))?.additionalContext
    expect(context).toContain("Codex Git sandbox guidance")
  })

  test.each([
    "git branch -d -- topic other",
    "git -C '/repo with spaces' branch -D -- topic",
    "git branch --delete topic || git for-each-ref refs/heads",
    "git branch -rd -- origin/topic",
  ])("gives a readback after a branch ref denial: %s", async (command) => {
    const advice = (await advise(command))?.additionalContext
    expect(advice).toContain("git for-each-ref")
    expect(advice).toContain("packed-refs")
    expect(advice).toContain("do not retry")
    expect(advice).not.toContain("ordinary sandbox first")
    const reviewed = getHookSpecificOutput(await evaluate("permission-failed", command))
    expect(reviewed?.additionalContext).toContain("git for-each-ref")
    expect(reviewed?.additionalContext).not.toContain("ordinary sandbox first")
    expect(reviewed?.permissionDecision).toBeUndefined()
  })

  test("keeps the git add ownership gate on compound deletion commands", async () => {
    const output = getHookSpecificOutput(
      await evaluate("permission-failed", "git add -- ours && git branch -d -- topic")
    )
    expect(output?.permissionDecision).toBe("deny")
    expect(output?.permissionDecisionReason).toContain("swiz:guardian-git-add-denial")
  })

  test("reconciles an interrupted deletion before another attempt", async () => {
    const output = getHookSpecificOutput(await evaluate("unknown", "git branch -d -- topic"))
    expect(output?.additionalContext).toContain("outcome is unknown")
    expect(output?.additionalContext).toContain("git for-each-ref")
    expect(output?.permissionDecision).toBeUndefined()
  })

  test("keeps an ordinary branch refusal out of permission recovery", async () => {
    const output = getHookSpecificOutput(await evaluate("failed", "git branch -d -- topic"))
    expect(output?.permissionDecision).toBe("deny")
    expect(output?.permissionDecisionReason).toContain("integration and PR history")
    expect(output?.permissionDecisionReason).not.toContain("Retry without")
  })

  test("explains recovery for an isolated Git permission failure", async () => {
    const specific = getHookSpecificOutput(await evaluate("permission-failed", "git fetch origin"))
    expect(specific?.additionalContext).toContain(".git/FETCH_HEAD")
    expect(specific?.additionalContext).toContain("ordinary sandbox first")
    expect(specific?.additionalContext).toContain("exact permission error")
  })

  test("preserves the denial after successful compound Git work", async () => {
    const specific = getHookSpecificOutput(
      await evaluate("succeeded", "git fetch origin && git rev-parse HEAD")
    )
    expect(specific?.permissionDecision).toBe("deny")
    expect(specific?.additionalContext).toBeUndefined()
  })
})

describe("gitAddAvoidanceMessage peer gating (issue #843 finding A)", () => {
  test("control: without peer files the commit -a route is offered", () => {
    const message = gitAddAvoidanceMessage(0, { known: true, files: [] })
    expect(message).toContain("git commit -a")
    expect(message).toContain("already tracked")
    expect(message).not.toContain("another live session")
  })

  test("peer files present: commit -a is refused and named as unsafe", () => {
    const message = gitAddAvoidanceMessage(0, {
      known: true,
      files: ["src/theirs.ts", "hooks/also-theirs.ts"],
    })
    expect(message).toContain("Do not use `git commit -a` here")
    expect(message).toContain("src/theirs.ts, hooks/also-theirs.ts")
    expect(message).toContain("stage their tracked modifications as yours")
    expect(message).not.toContain("run the normal commit workflow and then")
  })

  test("long peer lists are bounded", () => {
    const many = Array.from({ length: 12 }, (_, i) => `src/f${i}.ts`)
    const message = gitAddAvoidanceMessage(0, { known: true, files: many })
    expect(message).toContain("src/f9.ts, …")
    expect(message).not.toContain("src/f11.ts")
  })
  test("unknown discovery offers inspection without a whole-tree commit route", () => {
    const message = gitAddAvoidanceMessage(0, { known: false, reason: "query-failed" })
    expect(message).toContain("Inspect the intended checkout")
    expect(message).not.toContain("git commit -a")
  })
})
