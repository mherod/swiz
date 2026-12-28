import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { sortIssuesByScoreAndNumber } from "../hooks/stop-personal-repo-issues/issues.ts"
import { qualityResultsResponse } from "../hooks/stop-quality-checks.ts"
import { type CIRun, nextCiRun } from "../hooks/stop-ship-checklist/ci-workflow.ts"
import { BlockingStrategy } from "./dispatch/blockingStrategy.ts"
import { stripInternalDispatchFields } from "./dispatch/dispatch-wire.ts"
import {
  compareStopActions,
  readStopFinding,
  renderStopAction,
  type StopAction,
  selectStopAction,
} from "./stop-actions.ts"
import { fitsStopMessage, renderStopFinding } from "./stop-feedback.ts"
import { readStopFocus } from "./stop-focus.ts"
import { buildStopFocus, stopFocus, stopRelevance } from "./stop-urgency.ts"
import { projectStoreKey, writeTask as writeStoredTask } from "./tasks/task-repository.ts"
import { registerDispatchSessionLines, releaseDispatchSessionLines } from "./transcript-summary.ts"
import { getIncompleteDetails } from "./utils/stop-incomplete-tasks-core.ts"
import { useTempDir, writeTask } from "./utils/test-utils.ts"

const cwd = "/fixture"
const { create } = useTempDir("swiz-stop-focus-")
const focused = <T>(request: string, run: () => T) =>
  stopFocus.run(buildStopFocus({ cwd, request }), run)

function repair(id: string, reason: string, options: Partial<StopAction> = {}): StopAction {
  return {
    id,
    reason,
    title: "Repair the failure",
    kind: "repair",
    state: "failed",
    instruction: "Fix the error.",
    doneWhen: "The check passes.",
    ...options,
  }
}

const local = repair("z", "src/router.ts(42,7): error TS2339: Unknown route")
const ci = repair("a", "The integration workflow failed.", {
  instruction: "Inspect the logs with `gh run view 81 --log-failed`.",
})
const finding = (...actions: StopAction[]) => ({ file: "check.ts", actions, reason: "full report" })

describe("same-category Stop urgency", () => {
  test("chooses a concrete failing line unless the task targets the other run", () => {
    for (const actions of [
      [ci, local],
      [local, ci],
    ]) {
      const shapes = [[finding(...actions)], actions.map((action) => finding(action))]
      for (const reports of shapes) {
        expect(selectStopAction(reports)?.reason).toBe(renderStopAction(local))
        focused("Investigate CI run #81", () => {
          expect(selectStopAction(reports)?.reason).toBe(renderStopAction(ci))
          expect(compareStopActions(ci, local)).toBeLessThan(0)
        })
      }
    }
  })

  test("a runnable verification beats waiting even for a targeted run", () => {
    const wait = { ...ci, kind: "verify", state: "waiting" } as const
    const rerun = repair("z", "Lint did not run.", { kind: "verify", state: "unverified" })
    focused("Check CI run #81", () => {
      expect(selectStopAction([finding(wait, rerun)])?.reason).toBe(renderStopAction(rerun))
    })
  })

  test("a targeted task cannot displace a hold, a higher category or a human decision", () => {
    const hold = repair("z", "Another session owns this checkout.", {
      kind: "recovery",
      state: "hold",
    })
    const recovery = { ...local, kind: "recovery" } as const
    const security = { ...ci, kind: "security" } as const
    const human = { ...finding(), reason: "Approval required.", humanRequired: true }
    focused("Repair src/router.ts", () => {
      expect(selectStopAction([finding(local, recovery, hold)])?.reason).toBe(
        renderStopAction(hold)
      )
      expect(selectStopAction([finding(local, recovery, security)])?.reason).toBe(
        renderStopAction(security)
      )
      expect(selectStopAction([finding(security), human])).toEqual({
        reason: human.reason,
        humanRequired: true,
        hook: "check",
      })
    })
  })

  test("uses exact local paths and distinct task, issue, run and command references", () => {
    const focus = buildStopFocus({
      cwd,
      request: "Fix task #20 for issue #12 and CI run #33. Rerun bun run lint.",
      tasks: [
        { id: "2", status: "in_progress", subject: "Repair ./src/two.ts" },
        { id: "9", status: "completed", subject: "Retire src/old.ts" },
      ],
      writtenFiles: ["/fixture/src/one.ts", "/peer/src/other.ts"],
    })
    for (const target of ["Task #20", "#12", "gh run view 33", "bun run lint"]) {
      expect(stopRelevance(target, focus)).toBe(4)
    }
    expect(stopRelevance("/fixture/src/two.ts:4:2", focus)).toBe(2)
    expect(stopRelevance("./src/one.ts(1,2):", focus)).toBe(1)
    for (const other of [
      "#20",
      "Task #12",
      "#33",
      "#120",
      "CI run #330",
      "bun run lint:fix",
      "src/old.ts",
      "other/one.ts",
      "/peer/src/one.ts",
      "src/other.ts",
      "peer/project#12",
    ]) {
      expect(stopRelevance(other, focus)).toBe(0)
    }
  })

  test("ranks legacy reports by the selected action without searching unrelated log lines", () => {
    const review = {
      file: "stop-pr-feedback",
      reason: "PR #2 needs review.\nAlso mentions PR #12",
      actions: [],
    }
    const description = {
      file: "stop-pr-description.ts",
      reason: "PR #12 needs a description.",
      actions: [],
    }
    focused("Finish PR #12", () => {
      expect(selectStopAction([review, description])?.reason).toContain("PR #12")
    })
  })

  test("uses corroborating edits to distinguish two requested targets and ignores incidental references", () => {
    const focus = buildStopFocus({
      cwd,
      request: "Check src/router.ts and src/view.ts",
      writtenFiles: ["src/router.ts"],
    })
    const unrelated = repair("a", 'src/other.ts:2:1 cannot import "src/router.ts"')
    const second = repair("b", "src/view.ts:1:1 invalid")
    stopFocus.run(focus, () => {
      expect(selectStopAction([finding(unrelated, second, local)])?.reason).toBe(
        renderStopAction(local)
      )
      expect(selectStopAction([finding(unrelated, second)])?.reason).toBe(renderStopAction(second))
      expect(stopRelevance("src/view.ts src/view.ts")).toBe(stopRelevance("src/view.ts"))
    })
  })

  test("duplicate identities have a stable final tie-break", () => {
    const other = { ...local, reason: "src/two.ts:1:2 error" }
    expect(selectStopAction([finding(other, local)])).toEqual(
      selectStopAction([finding(local, other)])
    )
  })
})

describe("one next step per check", () => {
  test("a timestamp and a targeted warning do not hide the actual error", () => {
    const warning = "src/view.ts:8:2 warning: unused import"
    const error = "src/router.ts:9:1 error: warning is not defined"
    const banner = "17:27:10 Checking files"
    focused("Review src/view.ts", () => {
      for (const lines of [
        [banner, warning, error],
        [banner, error, warning],
      ]) {
        const message = renderStopFinding("stop-lint-staged", lines.join("\n"))
        expect(message).toContain(error)
        expect(message).not.toContain(warning)
      }
      const report = { file: "stop-lint-staged", actions: [], reason: warning }
      expect(selectStopAction([report, finding(local)])?.reason).toBe(renderStopAction(local))
    })
  })

  test("picks the current file within and across completed checks", async () => {
    const errors = ["src/other.ts:1:1 lint", "src/router.ts(42,7): error TS2339: Unknown route"]
    await focused("Fix src/router.ts", async () => {
      const lint = renderStopFinding("stop-lint-staged", errors.join("\n"))
      expect(lint).toContain("src/router.ts")
      const output = await qualityResultsResponse(
        [
          { command: "bun run lint", status: "failed", output: errors[0]! },
          { command: "bun run typecheck", status: "failed", output: errors.join("\n") },
        ],
        { cwd, settings: {} }
      )
      const report = readStopFinding("stop-quality-checks", output)
      expect(report.actions).toHaveLength(2)
      const result = selectStopAction([report])!
      expect(result.reason).toContain("bun run typecheck failed — src/router.ts(42,7)")
      expect(result.reason).not.toContain("other.ts")
      expect(fitsStopMessage(result.reason)).toBe(true)
    })
  })

  test("follows dependencies to actionable work, then recomputes when a blocker clears", () => {
    const tasks = [
      { id: "1", status: "in_progress", subject: "Unrelated work" },
      { id: "2", status: "in_progress", subject: "Ship issue #12", blockedBy: ["3"] },
      { id: "3", status: "pending", subject: "Verify", blockedBy: ["4"] },
      { id: "4", status: "pending", subject: "Repair" },
    ]
    focused("Finish issue #12", () => {
      expect(getIncompleteDetails(tasks)[0]).toBe("Repair (task #4)")
      tasks[3]!.status = "completed"
      expect(getIncompleteDetails(tasks)[0]).toBe("Verify (task #3)")
      tasks[2]!.status = "completed"
      expect(getIncompleteDetails(tasks)[0]).toBe("Ship issue #12 (task #2)")
    })
  })

  test("prefers work that immediately unblocks more tasks and skips a blocked cycle", () => {
    const task = (id: string, blockedBy: string[] = []) => ({
      id,
      status: "pending",
      subject: id,
      blockedBy,
    })
    const tasks = [task("1"), task("2", ["3"]), task("3", ["2"]), task("4", ["5"]), task("5")]
    expect(getIncompleteDetails(tasks)[0]).toBe("5 (task #5)")
    expect(getIncompleteDetails(tasks.toReversed())).toEqual(getIncompleteDetails(tasks))
  })

  test("keeps eligibility and prioritizes the referenced issue or run", () => {
    const issues = [12, 120].map((number) => ({ number, title: "Issue", labels: [] }))
    const runs: CIRun[] = [81, 82].map((databaseId) => ({
      databaseId,
      workflowName: `Workflow ${databaseId}`,
      event: "push",
      status: "completed",
      conclusion: "failure",
      createdAt: "2026-12-01T00:00:00Z",
    }))
    expect(sortIssuesByScoreAndNumber(issues)[0]?.number).toBe(120)
    focused("Resolve #12 and CI run #81", () => {
      expect(sortIssuesByScoreAndNumber(issues)[0]?.number).toBe(12)
      expect(nextCiRun(runs.toReversed()).databaseId).toBe(81)
      runs[0]!.conclusion = "timed_out"
      expect(nextCiRun(runs).databaseId).toBe(82)
    })
  })
})

describe("Stop dispatch focus", () => {
  test("ignores unrelated project tasks and tool output while using current-session task evidence", async () => {
    const home = await create()
    const session_id = `session-${crypto.randomUUID()}`
    await writeTask(home, session_id, {
      id: "1",
      subject: "Edit src/native.ts",
      status: "in_progress",
    })
    for (const id of ["abcd-2", "abcd-3"]) {
      await writeStoredTask(
        projectStoreKey(cwd),
        {
          id,
          subject: `Edit src/${id}.ts`,
          status: "in_progress",
          blocks: [],
          blockedBy: [],
          description: "",
        },
        cwd,
        join(home, ".claude", "tasks")
      )
    }
    const key = crypto.randomUUID()
    registerDispatchSessionLines(key, [
      JSON.stringify({ type: "user", message: { content: "Fix issue #92" } }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "c", name: "TaskCreate" }] },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "c", content: "Created #abcd-2 — issue #77" },
          ],
        },
      }),
    ])
    try {
      const focus = await readStopFocus(
        { cwd, session_id, _agent: "claude", _transcriptSessionLinesKey: key },
        home
      )
      expect(stopRelevance("src/native.ts", focus)).toBe(2)
      expect(stopRelevance("src/abcd-2.ts", focus)).toBe(2)
      expect(stopRelevance("src/abcd-3.ts", focus)).toBe(0)
      expect(stopRelevance("#92", focus)).toBe(4)
      expect(stopRelevance("#77", focus)).toBe(0)
    } finally {
      releaseDispatchSessionLines(key)
    }
  })

  test("a new user turn replaces older targets and edits in the same session", async () => {
    const edit = (path: string) =>
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: path } }] },
      })
    const focus = await readStopFocus({
      cwd,
      _transcriptSummary: {
        toolNames: ["Edit", "Edit"],
        writtenFiles: ["src/old.ts", "src/new.ts"],
        sessionLines: [
          JSON.stringify({ type: "user", message: { content: "Fix PR #12" } }),
          edit("src/old.ts"),
          JSON.stringify({
            type: "event_msg",
            payload: { type: "user_message", message: "Fix PR #37" },
          }),
          edit("src/new.ts"),
        ],
      },
    })
    expect(stopRelevance("#12 src/old.ts", focus)).toBe(0)
    expect(stopRelevance("src/new.ts", focus)).toBeGreaterThan(0)
    expect(stopRelevance("#37", focus)).toBeGreaterThan(stopRelevance("src/new.ts", focus))
    const noEditsYet = await readStopFocus({
      cwd,
      _transcriptSummary: {
        toolNames: ["Edit"],
        writtenFiles: ["src/old.ts"],
        sessionLines: [
          edit("src/old.ts"),
          JSON.stringify({ type: "user", message: { content: "Next issue" } }),
        ],
      },
    })
    expect(stopRelevance("src/old.ts", noEditsYet)).toBe(0)
  })

  test("concurrent Stop and SubagentStop dispatches choose their own target and expose no focus data", async () => {
    const other = repair("a", "src/two.ts:3:1 lint error")
    const groups = [local, other].map((action) => ({
      hook: {
        name: `stop-${action.id}`,
        event: "stop",
        run: () => ({
          decision: "block" as const,
          _stopActions: [action],
          reason: "Internal diagnostic",
        }),
      },
    }))
    const dispatch = async (file: string, sub: boolean) => {
      const event = sub ? "subagentStop" : "stop"
      const response = await new BlockingStrategy().execute({
        cwd,
        canonicalEvent: event,
        hookEventName: sub ? "SubagentStop" : "Stop",
        agentId: "claude",
        enrichedPayloadStr: JSON.stringify({
          cwd,
          _currentSessionToolUsage: {
            writtenFiles: [file],
            toolNames: ["Edit"],
            skillInvocations: [],
          },
        }),
        filteredGroups: [{ event, hooks: sub ? groups.toReversed() : groups }],
      })
      const wire = stripInternalDispatchFields(response)
      expect(wire.decision).toBe("block")
      expect(JSON.stringify(wire)).not.toMatch(/_stopActions|targets|Internal diagnostic/)
      return wire.reason
    }
    expect(
      await Promise.all([dispatch("src/router.ts", false), dispatch("src/two.ts", true)])
    ).toEqual([renderStopAction(local), renderStopAction(other)])
    expect(stopFocus.getStore()).toBeUndefined()
  })
})
