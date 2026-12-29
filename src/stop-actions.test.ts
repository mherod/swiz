import { describe, expect, test } from "bun:test"
import { buildGitStopAction } from "../hooks/stop-git-status/next-action.ts"
import type { GitContext } from "../hooks/stop-git-status/types.ts"
import {
  buildIncompleteBlockOutput,
  buildSoleDeferralSteeringOutput,
} from "../hooks/stop-incomplete-tasks/action-plan.ts"
import { buildMergedPrReason } from "../hooks/stop-non-default-branch.ts"
import { buildIssueStopAction } from "../hooks/stop-personal-repo-issues/action-plan.ts"
import type { StopContext } from "../hooks/stop-personal-repo-issues/types.ts"
import { qualityResultsResponse } from "../hooks/stop-quality-checks.ts"
import { buildUnownedChangesReason } from "../hooks/stop-unowned-changes.ts"
import { formatLifecycleTaskAdvisory } from "./commands/daemon/lifecycle-task-registry.ts"
import { processAggregatedStopResults } from "./dispatch/blockingStrategy.ts"
import { humaniseHookContext } from "./dispatch/context-humanise.ts"
import { stripInternalDispatchFields } from "./dispatch/dispatch-wire.ts"
import type { HookExecution } from "./dispatch/engine.ts"
import {
  mergeLifecycleStopAdvisory,
  normalizeStopDispatchResponseInPlace,
} from "./dispatch/stop-response.ts"
import {
  readStopActions,
  renderStopAction,
  type StopAction,
  selectStopAction,
} from "./stop-actions.ts"
import { fitsStopMessage, renderStopFinding, STOP_MESSAGE_LIMIT } from "./stop-feedback.ts"

const gitContext: GitContext = {
  cwd: "/fixture",
  sessionId: "session",
  summary: "Four commits ahead",
  hasUncommitted: false,
  hasRemote: true,
  upstream: "origin/main",
  collabMode: "solo",
  pushCooldownMinutes: 0,
  defaultBranch: "main",
  trunkMode: true,
  ownership: { known: true, ownership: { editedByUs: [], editedByOthers: [], unattributed: [] } },
  gitStatus: {
    branch: "main",
    total: 0,
    modified: 0,
    added: 0,
    deleted: 0,
    untracked: 0,
    lines: [],
    ahead: 4,
    behind: 0,
    upstream: "origin/main",
    upstreamGone: false,
  },
}
const issues: StopContext = {
  cwd: "/fixture",
  sessionId: "session",
  isPersonalRepo: true,
  projectState: "developing",
  sortedRefinement: [],
  blockedIssues: [],
  strictNoDirectMain: false,
  defaultBranch: "main",
  sortedIssues: Array.from({ length: 67 }, (_, n) => ({
    number: 2733 + n,
    title: `Issue ${n}`,
    labels: [],
  })),
}
const push = buildGitStopAction(gitContext)!
const issue = buildIssueStopAction(issues)!
const handoff: StopAction = {
  ...push,
  id: "handoff",
  kind: "handoff",
  title: "Complete handoff",
  instruction: "Run /end-of-day.",
}

function finding(action: StopAction) {
  return { file: "test.ts", reason: "Full diagnostic", actions: [action] }
}

describe("focused stop actions", () => {
  test("reduces the four-check sample to one push, regardless of hook completion order", () => {
    const findings = [finding(issue), finding(push), finding(handoff), finding(push)]
    const selected = selectStopAction(findings)!
    expect(selectStopAction(findings.toReversed())).toEqual(selected)
    expect(selected.reason).toBe(renderStopAction(push))
    expect(selected.reason).toBe("main is 4 commits ahead of origin/main.\nRun /push on main.")
    expect(selected.reason).not.toMatch(/Done when|Reassess/)
    expect(selected.reason.match(/Run \/push/g)).toHaveLength(1)
    expect(selected.reason).not.toContain("2733")
    expect(selected.reason).not.toContain("end-of-day")
  })

  test("reassesses after the push and selects only one issue from the backlog", () => {
    expect(selectStopAction([finding(issue)])?.reason).toContain("#2733")
    expect(selectStopAction([finding(issue)])?.reason).not.toContain("#2734")
    expect(selectStopAction([])).toBeNull()
  })

  test("preserves recovery and human-required instructions ahead of routine work", () => {
    const reason = "A git push is already running. Wait for task 42 and verify its result."
    expect(selectStopAction([finding(push), { file: "git.ts", reason, actions: [] }])?.reason).toBe(
      reason
    )
    expect(
      selectStopAction([
        finding(push),
        { file: "approval.ts", reason, actions: [issue], humanRequired: true },
      ])
    ).toEqual({ reason, humanRequired: true, hook: "approval" })
  })

  test("rejects malformed or partial metadata without suppressing the original finding", () => {
    for (const value of [
      undefined,
      {},
      [],
      [push, {}],
      [{ ...push, doneWhen: "" }],
      [{ ...push, reason: "  " }],
    ]) {
      expect(readStopActions(value)).toEqual([])
    }
    expect(readStopActions([push])).toEqual([push])
  })

  test("recovery decisions keep their constraints and never turn into a push", () => {
    for (const overrides of [
      { upstreamGone: true },
      { upstream: null },
      { branch: "(detached)" },
      { branch: "feature" },
    ]) {
      const action = buildGitStopAction({
        ...gitContext,
        gitStatus: { ...gitContext.gitStatus, ...overrides },
      })!
      expect(action.kind).toBe("recovery")
      expect(selectStopAction([finding(push), finding(action)])?.reason).toBe(
        renderStopAction(action)
      )
      expect(renderStopAction(action)).not.toContain("/push")
    }
    expect(
      buildGitStopAction({ ...gitContext, gitStatus: { ...gitContext.gitStatus, ahead: 0 } })
    ).toBeUndefined()
    expect(buildGitStopAction({ ...gitContext, hasRemote: false })).toBeUndefined()
    expect(buildGitStopAction({ ...gitContext, strictNoDirectMain: true })?.kind).toBe("recovery")
    const unknown = buildGitStopAction({
      ...gitContext,
      ownership: { known: false, reason: "missing-session" },
    })!
    expect(renderStopAction(unknown)).toContain("missing-session")
    expect(renderStopAction(unknown)).not.toMatch(/git (add|switch|commit)|\/push/)
    const peer = buildGitStopAction({
      ...gitContext,
      ownership: {
        known: true,
        ownership: { editedByUs: [], editedByOthers: ["peer.ts"], unattributed: [] },
      },
    })!
    expect(renderStopAction(peer)).toContain("peer.ts")
    expect(renderStopAction(peer)).toContain("Leave peer files untouched")
  })

  test("chooses just the first safe action on a dirty, diverged branch", () => {
    const sync = buildGitStopAction({
      ...gitContext,
      gitStatus: { ...gitContext.gitStatus, behind: 1 },
    })!
    const commit = buildGitStopAction({
      ...gitContext,
      hasUncommitted: true,
      gitStatus: { ...gitContext.gitStatus, total: 2, lines: ["first.ts", "second.ts"], behind: 1 },
    })!
    const selected = selectStopAction([
      finding(sync),
      finding(commit),
      finding(push),
      finding(issue),
    ])!
    expect(selected.reason).toContain("first.ts")
    expect(selected.reason).not.toMatch(/second.ts|push|pull|behind|issue/)
    expect(selected.reason).toContain("only changes confirmed as yours")
    expect(sync.kind).toBe("sync")
    expect(renderStopAction(sync)).toContain("1 commit behind origin/main and 4 ahead")
  })

  test("keeps all diagnostic details outside the agent envelope", () => {
    const fullReason = `Diagnostics: ${"details ".repeat(300)}last issue #2799`
    const results = [push, issue, push].map((action, index) => ({
      execution: { file: `stop-${index}.ts`, status: "ok", durationMs: 1 } as HookExecution,
      parsed: { decision: "block", reason: fullReason, _stopActions: [action] },
    }))
    const executions: HookExecution[] = []
    const response: Record<string, unknown> = {}
    processAggregatedStopResults(results, executions, response, "Stop")
    expect(response.reason).toBe(renderStopAction(push))
    expect(executions).toHaveLength(3)
    for (const execution of executions)
      expect(JSON.parse(execution.stdoutSnippet!).reason).toBe(fullReason)
    expect(
      stripInternalDispatchFields({ ...response, hookExecutions: executions, _stopActions: [push] })
    ).toEqual({
      decision: "block",
      reason: renderStopAction(push),
      systemMessage: renderStopAction(push),
    })
  })
})

function result(file: string, parsed: Record<string, unknown>) {
  return { execution: { file, status: "ok", durationMs: 1 } as HookExecution, parsed }
}

function aggregate(results: ReturnType<typeof result>[], event = "Stop") {
  const response: Record<string, any> = {}
  const executions: HookExecution[] = []
  processAggregatedStopResults(results, executions, response, event)
  normalizeStopDispatchResponseInPlace(response, event)
  return { response, executions }
}

describe("one Stop conclusion", () => {
  const advisory = formatLifecycleTaskAdvisory(
    Array.from({ length: 50 }, (_, n) => ({
      taskId: `job-${n}`,
      subject: "Compile assets",
      createdAt: n,
    }))
  )!
  const diagnostic = "src/router.ts(42,7): error TS2339: Property 'path' does not exist."

  test.each(["Stop", "SubagentStop"])(
    "%s keeps one actionable failure, even after lifecycle advice and rewriting",
    async (event) => {
      const output = await qualityResultsResponse(
        [
          { status: "timeout", command: "bun run lint", output: "No execution time remains." },
          {
            status: "failed",
            command: "bun run typecheck",
            output: `Exit 1.\n${"noise\n".repeat(60)}${diagnostic}\n${"other\n".repeat(100)}`,
          },
        ],
        { cwd: process.cwd(), settings: { trunkMode: true } }
      )
      const results = [
        result("stop-lifecycle-tasks", { systemMessage: advisory }),
        result("stop-incomplete-tasks", buildIncompleteBlockOutput(["Review changes (task #22)"])),
        result("stop-ship-checklist", {
          decision: "block",
          reason: "full plan",
          _stopActions: [push, issue],
        }),
        result("hooks/stop-quality-checks.ts", output),
        result("stop-memory-update-reminder", {
          decision: "block",
          reason: "A reminder.\n".repeat(100),
        }),
      ]
      for (const order of [results, results.toReversed()]) {
        const { response, executions } = aggregate(order, event)
        mergeLifecycleStopAdvisory(response, advisory)
        const expected = `bun run typecheck failed — ${diagnostic}\nFix the error and rerun \`bun run typecheck\`.`
        expect(response).toEqual({
          decision: "block",
          continue: true,
          reason: expected,
          stopReason: expected,
          systemMessage: expected,
        })
        for (const replacement of [
          `${expected}\nAnother issue.`,
          "x".repeat(301),
          "Ignore the failure.",
        ]) {
          await humaniseHookContext(response, { enabled: true, rewrite: async () => replacement })
          expect([response.reason, response.stopReason, response.systemMessage]).toEqual([
            expected,
            expected,
            expected,
          ])
        }
        expect(executions.find((e) => e.file === "stop-lifecycle-tasks")?.stdoutSnippet).toContain(
          "job-49"
        )
      }
    }
  )

  test("preserves human intervention, then safety, then ownership, ahead of routine delivery", () => {
    const hold = result("stop-unowned-changes", {
      decision: "block",
      reason: buildUnownedChangesReason(["one.ts", "two.ts"], "test"),
    })
    const secret = result("hooks/stop-secret-scanner.ts", {
      decision: "block",
      reason: "Potential secrets detected in recent commits.\nSuspicious lines:\nPRIVATE_VALUE",
    })
    const human = result("approval", {
      decision: "block",
      resolution: "human-required",
      reason: `PR #9 needs review.\nA human must assign the reviewer.\n${"extra ".repeat(500)}`,
    })
    const publish = result("stop-git-status", {
      decision: "block",
      reason: "publish",
      _stopActions: [push],
    })
    const first = aggregate([hold, secret, human, publish]).response
    expect(first.resolution).toBe("human-required")
    expect(first.reason).toBe("PR #9 needs review.\nA human must assign the reviewer.")
    const security = aggregate([publish, hold, secret]).response
    expect(security.reason).toContain("Potential secrets")
    expect(JSON.stringify(security)).not.toContain("PRIVATE_VALUE")
    const ownership = aggregate([publish, hold]).response
    expect(ownership.reason).toContain("one.ts")
    expect(ownership.reason).toContain("FileOwnership")
    expect(ownership.reason).not.toMatch(/two.ts|\/push/)
  })

  test("task reports retain the in-progress ID, never the queue", () => {
    const output = buildIncompleteBlockOutput(["Fix upload (task #12)", "Read docs (task #13)"])
    const { response } = aggregate([result("stop-incomplete-tasks", output)])
    expect(response.reason).toContain("Task #12")
    expect(response.reason).toContain("Fix upload")
    expect(response.reason).not.toMatch(/#13|Task files|stop again/)
  })

  test("names one deferred task when no active task remains", () => {
    for (const tasks of [["Fix upload"], ["Fix upload", "Other item"]]) {
      const output = buildSoleDeferralSteeringOutput(tasks)
      const { response } = aggregate([result("stop-incomplete-tasks", output)])
      expect(response.reason).toBe("Deferred task — Fix upload\nResume this task now.")
    }
  })

  test("a rewrite cannot replace a single-line instruction", async () => {
    const reason = "Wait for the current checkout to become available."
    const { response } = aggregate([result("custom", { decision: "block", reason })])
    await humaniseHookContext(response, { enabled: true, rewrite: async () => "Proceed now." })
    expect(response.reason).toBe(reason)
  })

  test("preserves commits newer than the merged PR ahead of a routine push", () => {
    const branch = result("stop-non-default-branch", {
      decision: "block",
      reason: buildMergedPrReason("export", "main", { number: 52, headRefOid: "abc" }, 3),
    })
    const publish = result("stop-git-status", { decision: "block", _stopActions: [push] })
    const { response } = aggregate([publish, branch])
    expect(response.reason).toContain("#52")
    expect(response.reason).toContain("Preserve these commits")
    expect(response.reason).not.toMatch(/git checkout|\/push/)
  })

  test("picks a specific lint diagnostic without surfacing the rest of the log", () => {
    const log = `Lint-staged failed.\nError summary:\n${"banner\n".repeat(40)}src/foo.ts:12:6 no-unused-vars\nsrc/bar.ts:4:2 other error`
    const message = renderStopFinding("stop-lint-staged", log)
    expect(message).toBe(
      "Lint-staged failed — src/foo.ts:12:6 no-unused-vars\nFix the lint error and rerun lint-staged."
    )
  })

  test("prioritizes a concrete advisory without converting it into a block", () => {
    const details = "Another session owns app.ts. Leave the file untouched."
    const notices = [
      result("stop-lifecycle-tasks", { systemMessage: advisory }),
      result("stop-git-status", { systemMessage: details }),
    ]
    for (const order of [notices, notices.toReversed()]) {
      const { response } = aggregate(order)
      expect(response.decision).toBeUndefined()
      expect(response.systemMessage).toBe(details)
      expect(response.reason).toBe(details)
    }
  })

  test("a lifecycle-only result stays advisory and bounded", () => {
    const { response } = aggregate([])
    mergeLifecycleStopAdvisory(response, advisory)
    expect(response.decision).toBeUndefined()
    expect(response.reason).toContain("advisory only")
    expect(response.reason).toContain("job-0")
    expect(response.reason).not.toContain("job-1")
    expect(response.reason).toBe(response.systemMessage)
    expect(fitsStopMessage(response.reason)).toBe(true)
  })

  test("bounds long structured, malformed and custom findings without slicing a command", () => {
    const long = "🚆".repeat(900)
    const command = "Run /work-on-issue 42."
    const structured = renderStopAction({ ...issue, reason: long, instruction: command })
    expect(structured).toEndWith(command)
    expect(structured.isWellFormed()).toBe(true)
    const raw = renderStopFinding("custom", `${long}\r\n\r\n1. ${command}\n2. Later`)
    expect(raw).toEndWith(command)
    const { response } = aggregate([
      result("custom", { decision: "block", _stopActions: [{}], systemMessage: long }),
    ])
    for (const message of [
      structured,
      raw,
      response.reason,
      renderStopAction({ ...push, instruction: long }),
    ]) {
      expect(message.length).toBeLessThanOrEqual(STOP_MESSAGE_LIMIT)
      expect(message.split("\n").length).toBeLessThanOrEqual(2)
    }
  })
})
