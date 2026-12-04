import { describe, expect, spyOn, test } from "bun:test"
import { abortGhCall, recordGhIncident } from "../src/gh-call-window.ts"
import { noteUnavailableGithubAdvice } from "../src/github-advisories.ts"
import * as git from "./stop-git-status.ts"
import * as issues from "./stop-personal-repo-issues/evaluate.ts"
import { buildUnifiedActionPlan, formatStopMessage } from "./stop-ship-checklist/action-plan.ts"
import * as ci from "./stop-ship-checklist/ci-workflow.ts"
import * as checklist from "./stop-ship-checklist/context.ts"
import {
  collectShipChecklistStopParsed,
  evaluateStopShipChecklist,
  settleShipChecklistTask,
} from "./stop-ship-checklist/evaluate.ts"
import type { WorkflowStep } from "./stop-ship-checklist/types.ts"

describe("stop-ship-checklist modular structure", () => {
  const input = { cwd: "/repo", session_id: "checklist-incident" }
  const context = {
    cwd: input.cwd,
    sessionId: input.session_id,
    gates: { git: true, ci: true, issues: true },
  }

  test("reports a shared incident once, retains local blockers and never marks deferred checks passed", async () => {
    using resolution = spyOn(checklist, "resolveShipChecklistContext").mockResolvedValue(context)
    using local = spyOn(git, "collectGitWorkflowStop").mockResolvedValue({ kind: "ok" })
    using ciReads = spyOn(ci, "collectCiWorkflow").mockResolvedValue(null)
    using issueReads = spyOn(issues, "collectPersonalRepoIssuesStopParsed").mockResolvedValue(null)
    recordGhIncident("HTTP 503", true)
    const first = await evaluateStopShipChecklist(input)
    expect(first).toEqual({ systemMessage: expect.stringContaining("deferred") })
    expect(await evaluateStopShipChecklist(input)).toEqual({})
    const result = await collectShipChecklistStopParsed(input)
    expect(result?.githubDeferred).toBe(true)
    expect(
      await settleShipChecklistTask(input, result, () => {
        throw new Error("false pass")
      })
    ).toBe(false)
    local.mockResolvedValue({
      kind: "hookOutput",
      output: { reason: "Commit the remaining local edits." },
    })
    expect(await collectShipChecklistStopParsed(input)).toMatchObject({
      blocked: true,
      githubDeferred: true,
      steps: [{ kind: "git", summary: "Commit the remaining local edits." }],
    })
    expect(resolution).toHaveBeenCalled()
    expect(ciReads).not.toHaveBeenCalled()
    expect(issueReads).not.toHaveBeenCalled()
  })

  test("a hosted read becoming unavailable mid-check preserves the independent local finding", async () => {
    using resolution = spyOn(checklist, "resolveShipChecklistContext").mockResolvedValue(context)
    using local = spyOn(git, "collectGitWorkflowStop").mockResolvedValue({
      kind: "hookOutput",
      output: { reason: "Unpublished local commits." },
    })
    using ciReads = spyOn(ci, "collectCiWorkflow").mockImplementation(() => {
      try {
        abortGhCall()
      } catch {
        return Promise.resolve(null)
      }
    })
    using issueReads = spyOn(issues, "collectPersonalRepoIssuesStopParsed").mockResolvedValue(null)
    const collect = () => collectShipChecklistStopParsed(input)
    expect(await collect()).toMatchObject({
      blocked: true,
      githubDeferred: true,
      steps: [{ kind: "git" }],
    })
    ciReads.mockImplementation(() => {
      noteUnavailableGithubAdvice()
      return Promise.resolve(null)
    })
    expect((await collect())?.githubDeferred).toBe(true)
    ciReads.mockResolvedValue(null)
    expect((await collect())?.githubDeferred).toBe(false)
    expect(resolution).toHaveBeenCalledTimes(3)
    expect(local).toHaveBeenCalledTimes(3)
    expect(issueReads).toHaveBeenCalledTimes(3)
  })

  test("formats workflow groups as numbered top-level steps", () => {
    const message = formatStopMessage([
      {
        kind: "git",
        summary: "Repository needs a commit.",
        planSteps: ["git add .", 'git commit -m "fix(scope): summary"'],
      },
      {
        kind: "issues",
        summary: "Issues need attention.",
        planSteps: ["Read issue #618", "Implement the fix"],
      },
    ])

    expect(message).toContain("  1. Repository")
    expect(message).toContain("     a. git add .")
    expect(message).toContain("  2. Issues and pull requests")
    expect(message).not.toContain("Single action plan (do in this order):\n     a. Repository")
  })
})

describe("stop-ship-checklist composition with personal-repo issue steps (#619)", () => {
  test("issues-only checklist renders open issues heading", () => {
    const steps: WorkflowStep[] = [
      {
        kind: "issues",
        summary: "Open issues assigned to you need pickup.",
        planSteps: ["Pick up #42 Add rate limiting", ["/work-on-issue 42"]],
      },
    ]
    const message = formatStopMessage(steps)
    expect(message).toContain("### Open issues and pull requests")
    expect(message).toContain("Open issues assigned to you need pickup")
  })

  test("issue steps are ordered after git and CI steps", () => {
    const steps: WorkflowStep[] = [
      {
        kind: "issues",
        summary: "Issues waiting.",
        planSteps: ["Pick up #1"],
      },
      {
        kind: "git",
        summary: "Uncommitted changes.",
        planSteps: ["git add .", "git commit"],
      },
    ]
    const { plan } = buildUnifiedActionPlan(steps)
    const gitIdx = plan.indexOf("Repository")
    const issuesIdx = plan.indexOf("Issues and pull requests")
    expect(gitIdx).toBeGreaterThanOrEqual(0)
    expect(issuesIdx).toBeGreaterThan(gitIdx)
  })

  test("issue steps rendered with separate section heading from git steps", () => {
    const steps: WorkflowStep[] = [
      {
        kind: "git",
        summary: "Push your changes.",
        planSteps: ["git push origin main"],
      },
      {
        kind: "issues",
        summary: "Two issues need attention.",
        planSteps: ["Pick up #10 Fix login bug", "Pick up #11 Add tests"],
      },
    ]
    const message = formatStopMessage(steps)
    expect(message).toContain("### Repository")
    expect(message).toContain("### Open issues and pull requests")
    // Issue plan steps are listed under issues, not under git
    const repoIdx = message.indexOf("### Repository")
    const issuesIdx = message.indexOf("### Open issues and pull requests")
    expect(issuesIdx).toBeGreaterThan(repoIdx)
  })

  test("issue kind flag distinguishes issue steps from git and ci steps", () => {
    const gitStep: WorkflowStep = { kind: "git", summary: "Commit needed.", planSteps: [] }
    const ciStep: WorkflowStep = { kind: "ci", summary: "CI failing.", planSteps: [] }
    const issuesStep: WorkflowStep = {
      kind: "issues",
      summary: "Issues need pickup.",
      planSteps: [],
    }
    // Verify kind discrimination used by the shouldMergeTasks guard in evaluate.ts
    expect(gitStep.kind).not.toBe("issues")
    expect(ciStep.kind).not.toBe("issues")
    expect(issuesStep.kind).toBe("issues")
  })
})

describe("stop-ship-checklist task lifecycle", () => {
  test("completes the hook-owned task after a clean checklist", async () => {
    const calls: unknown[][] = []
    const completeTask = (...args: unknown[]) => {
      calls.push(args)
      return Promise.resolve(true)
    }

    const completed = await settleShipChecklistTask(
      {
        session_id: "session-1",
        cwd: "/workspace",
      },
      { blocked: false, steps: [] },
      completeTask
    )

    expect(completed).toBe(true)
    expect(calls).toEqual([
      [
        "session-1",
        "Complete ship checklist before stopping",
        {
          cwd: "/workspace",
          evidence: "note:ship checklist passed",
        },
      ],
    ])
  })

  test("does not complete the task when evaluation failed or remains blocked", async () => {
    let calls = 0
    const completeTask = () => {
      calls++
      return Promise.resolve(true)
    }
    const input = { session_id: "session-1", cwd: "/workspace" }

    expect(await settleShipChecklistTask(input, null, completeTask)).toBe(false)
    expect(
      await settleShipChecklistTask(
        input,
        {
          blocked: true,
          steps: [{ kind: "git", summary: "Push required.", planSteps: [] }],
        },
        completeTask
      )
    ).toBe(false)
    expect(calls).toBe(0)
  })
})
