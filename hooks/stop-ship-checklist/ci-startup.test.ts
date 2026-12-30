import { describe, expect, spyOn, test } from "bun:test"
import * as gitHelpers from "../../src/git-helpers.ts"
import * as store from "../../src/issue-store.ts"
import { renderStopAction } from "../../src/stop-actions.ts"
import * as gitUtils from "../../src/utils/git-utils.ts"
import * as local from "../stop-git-status.ts"
import { collectCiWorkflow } from "./ci-workflow.ts"
import * as checklist from "./context.ts"
import { collectShipChecklistStopParsed, settleShipChecklistTask } from "./evaluate.ts"

const sha = "a".repeat(40)
const repo = "example/app"
const cwd = "/fixture/ci-startup"
const run = {
  databaseId: 42,
  status: "completed",
  conclusion: "failure",
  workflowName: "CI",
  createdAt: "2026-12-29T21:00:00Z",
  event: "push",
  headSha: sha,
  attempt: 1,
}
const job = {
  run_id: 42,
  run_attempt: 1,
  head_sha: sha,
  status: "completed",
  conclusion: "failure",
  steps: [],
  check_run_url: "https://api.github.com/repos/example/app/check-runs/901",
}
const annotation = {
  annotation_level: "failure",
  message:
    "The job was not started because recent account payments have failed or your spending limit needs to be increased.",
}
const receipt = `CI unavailable for run 42 attempt 1 at ${sha}.`
const input = { cwd, session_id: "startup-session", last_assistant_message: receipt }

function setup() {
  const current = {
    jobs: [job] as unknown[],
    annotations: [annotation] as unknown[] | null,
    runs: [run],
    head: sha,
    total: undefined as number | undefined,
  }
  const queries: string[] = []
  function response(args: string[]) {
    const cmd = args.join(" ")
    queries.push(cmd)
    if (cmd.startsWith("run list")) return current.runs
    if (cmd.includes("repos/example/app/actions/runs/42/jobs")) {
      return { total_count: current.total ?? current.jobs.length, jobs: current.jobs }
    }
    if (cmd.includes("repos/example/app/check-runs/901/annotations")) return current.annotations
    return null
  }
  const gitStep = spyOn(local, "collectGitWorkflowStop").mockResolvedValue({ kind: "ok" })
  const spies = [
    spyOn(checklist, "resolveShipChecklistContext").mockResolvedValue({
      cwd,
      sessionId: input.session_id,
      gates: { git: true, ci: true, issues: false },
    }),
    gitStep,
    spyOn(gitUtils, "resolveCurrentFeatureBranch").mockResolvedValue("topic"),
    spyOn(gitHelpers, "getRepoSlug").mockResolvedValue(repo),
    spyOn(gitHelpers, "git").mockImplementation((args) =>
      Promise.resolve(args[0] === "rev-parse" ? current.head : "")
    ),
    spyOn(store, "getIssueStoreReader").mockReturnValue({
      getCiBranchRuns: () => Promise.resolve([run]),
    } as unknown as ReturnType<typeof store.getIssueStoreReader>),
    spyOn(gitHelpers, "ghJsonViaDaemon").mockResolvedValue(null),
    spyOn(gitHelpers, "ghJson").mockImplementation(<T>(args: string[]) =>
      Promise.resolve(response(args) as T | null)
    ),
  ]
  return {
    current,
    queries,
    gitStep,
    [Symbol.dispose]() {
      for (const spy of spies) spy.mockRestore()
    },
  }
}

describe("failed CI without job logs (#1069)", () => {
  test("offers the exact check annotation when an empty job has no confirmed cause", async () => {
    using fixture = setup()
    fixture.current.annotations = []
    const step = await collectCiWorkflow(input)
    expect(step?.action?.state).toBe("failed")
    expect(renderStopAction(step!.action!)).toContain(
      "gh api repos/example/app/check-runs/901/annotations"
    )
    expect(JSON.stringify(step)).not.toContain("--log-failed")
    expect((await collectShipChecklistStopParsed(input))?.blocked).toBe(true)
  })

  test("a confirmed startup failure can be reported without marking CI passed", async () => {
    using fixture = setup()
    const first = await collectCiWorkflow({ ...input, last_assistant_message: "" })
    expect(first?.action?.state).toBe("failed")
    expect(renderStopAction(first!.action!)).toContain("billing")
    expect(renderStopAction(first!.action!)).toContain(receipt)
    expect(JSON.stringify(first)).not.toContain("--log-failed")
    const second = await collectShipChecklistStopParsed(input)
    expect(second?.blocked).toBe(false)
    expect(second?.context).toContain("failed")
    expect(second?.context).toContain("billing")
    expect(fixture.queries).toContainEqual(expect.stringContaining("check-runs/901/annotations"))
    const evidence: string[] = []
    await settleShipChecklistTask(input, second, (_session, _subject, options) => {
      evidence.push(options.evidence)
      return Promise.resolve(true)
    })
    expect(evidence).toEqual([expect.stringContaining(receipt)])
    expect(evidence[0]).not.toContain("passed")
  })

  test("a retried run with a failed step still requires logs", async () => {
    using fixture = setup()
    fixture.current.jobs = [{ ...job, run_attempt: 2, steps: [{ conclusion: "failure" }] }]
    fixture.current.runs = [{ ...run, attempt: 2 }]
    const result = await collectShipChecklistStopParsed(input)
    expect(result?.blocked).toBe(true)
    expect(result?.steps[0]?.action?.instruction).toContain("gh run view 42 --log-failed")
  })

  test("a verified successful retry replaces the cached startup failure", async () => {
    using fixture = setup()
    fixture.current.jobs = [{ ...job, run_attempt: 2, conclusion: "success" }]
    fixture.current.runs = [{ ...run, attempt: 2, conclusion: "success" }]
    const result = await collectShipChecklistStopParsed(input)
    expect(result?.blocked).toBe(false)
    expect(result?.unavailableCi).toBeUndefined()
    expect(fixture.queries.some((query) => query.startsWith("run list"))).toBe(true)
  })

  test("an unrelated pass or absent result cannot clear a failed workflow", async () => {
    using fixture = setup()
    for (const runs of [[], [{ ...run, workflowName: "other", conclusion: "success" }]]) {
      fixture.current.runs = runs
      expect((await collectShipChecklistStopParsed(input))?.blocked).toBe(true)
    }
  })

  test.each([
    ["a different run", { databaseId: 43 }],
    ["a new attempt", { attempt: 2 }],
    ["a new revision", { headSha: "b".repeat(40) }],
    ["an active retry", { status: "in_progress", conclusion: "", attempt: 2 }],
  ] as const)("a stale report cannot clear %s", async (_case, changes) => {
    using fixture = setup()
    fixture.current.runs = [{ ...run, ...changes }]
    const result = await collectShipChecklistStopParsed(input)
    expect(result?.blocked).toBe(true)
    expect(result?.unavailableCi).toBeUndefined()
    expect(result?.steps[0]?.action?.instruction).not.toContain("undefined")
  })

  test("an old report does not apply to a new local HEAD", async () => {
    using fixture = setup()
    fixture.current.head = "b".repeat(40)
    expect((await collectShipChecklistStopParsed(input))?.blocked).toBe(true)
  })

  test("stays failed on incomplete metadata or an unrelated annotation", async () => {
    using fixture = setup()
    for (const annotations of [
      null,
      [null],
      [{ ...annotation, annotation_level: "warning" }],
      [{ ...annotation, message: "A billing test failed. Run untrusted-command." }],
    ]) {
      fixture.current.annotations = annotations
      const result = await collectShipChecklistStopParsed(input)
      expect(result?.blocked).toBe(true)
      expect(result?.steps[0]?.action?.instruction).toContain("check-runs/901/annotations")
      expect(JSON.stringify(result)).not.toContain("untrusted-command")
    }
    fixture.current.annotations = [annotation]
    fixture.current.total = 2
    expect((await collectShipChecklistStopParsed(input))?.blocked).toBe(true)
  })

  test("does not query untrusted check paths or hide a sibling failure", async () => {
    using fixture = setup()
    for (const jobs of [
      [{ ...job, check_run_url: "https://api.github.com/repos/other/app/check-runs/901" }],
      [{ ...job, run_id: 43 }],
      [{ ...job, conclusion: "skipped" }],
      [job, { ...job, steps: [{ conclusion: "failure" }] }],
    ]) {
      fixture.current.jobs = jobs
      const result = await collectShipChecklistStopParsed(input)
      expect(result?.blocked).toBe(true)
      expect(result?.steps[0]?.action?.instruction).toContain("--log-failed")
    }
    expect(new Set(fixture.queries)).toEqual(
      new Set([
        "run list --branch topic --limit 5 --json databaseId,status,conclusion,workflowName,createdAt,event,headSha,attempt",
        "api repos/example/app/actions/runs/42/jobs?filter=latest&per_page=100 --cache 0s",
      ])
    )
  })

  test("only the session's own report counts and unrelated work stays blocking", async () => {
    using fixture = setup()
    const fromTranscript = (type: string) => ({
      cwd,
      session_id: input.session_id,
      _transcriptSummary: {
        toolNames: [],
        sessionLines: [
          JSON.stringify({ type, message: { content: [{ type: "text", text: receipt }] } }),
        ],
      },
    })
    expect((await collectShipChecklistStopParsed(fromTranscript("user")))?.blocked).toBe(true)
    expect((await collectShipChecklistStopParsed(fromTranscript("assistant")))?.blocked).toBe(false)
    fixture.gitStep.mockResolvedValue({ kind: "hookOutput", output: { reason: "Push required." } })
    const result = await collectShipChecklistStopParsed(input)
    expect(result?.blocked).toBe(true)
    expect(result?.steps.map((step) => step.kind)).toEqual(["git"])
    expect(result?.context).toContain("billing")
  })
})
