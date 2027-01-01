import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { join } from "node:path"
import * as plan from "../../src/action-plan.ts"
import { offerStopReport } from "../../src/dispatch/stop-issue-reports.ts"
import * as git from "../../src/git-helpers.ts"
import { renderStopAction } from "../../src/stop-actions.ts"
import * as taskIo from "../../src/utils/session-task-io.ts"
import { useTempDir } from "../../src/utils/test-utils.ts"
import * as ci from "../stop-ship-checklist/ci-workflow.ts"
import * as checklist from "../stop-ship-checklist/context.ts"
import { evaluateStopShipChecklist } from "../stop-ship-checklist/evaluate.ts"
import * as background from "./background-push-detector.ts"
import * as context from "./context.ts"
import { collectGitWorkflowStop, evaluateStopGitStatus } from "./evaluate.ts"
import * as cooldown from "./push-cooldown-validator.ts"
import type { GitContext } from "./types.ts"

const tmp = useTempDir("swiz-push-handoff-")
afterEach(() => mock.restore())

function setup() {
  const state = {
    cwd: "/fixture/app",
    branch: "main",
    upstream: "origin/main",
    head: "a".repeat(40),
    base: "b".repeat(40),
    remote: "b".repeat(40),
    url: "https://example.org/owner/app.git",
    ahead: 5,
  }
  const input = { cwd: state.cwd, session_id: "review", _stopContinuationMode: "delivery" }
  const snapshot: GitContext = {
    ...state,
    sessionId: input.session_id,
    summary: "Pending publication",
    hasUncommitted: false,
    hasRemote: true,
    collabMode: "solo",
    pushCooldownMinutes: 0,
    trunkMode: true,
    defaultBranch: "main",
    ownership: { known: true, ownership: { editedByUs: [], editedByOthers: [], unattributed: [] } },
    gitStatus: {
      ...state,
      lines: [],
      total: 0,
      modified: 0,
      added: 0,
      deleted: 0,
      untracked: 0,
      behind: 0,
      upstreamGone: false,
    },
  }
  spyOn(context, "resolveGitContext").mockImplementation(() =>
    Promise.resolve({
      ...snapshot,
      cwd: state.cwd,
      upstream: state.upstream,
      gitStatus: { ...snapshot.gitStatus, ...state },
    })
  )
  const queries = spyOn(git, "git").mockImplementation((args) => {
    if (args[0] === "rev-parse") {
      return Promise.resolve(
        [state.cwd, state.head, state.base, state.branch, state.upstream].join("\n")
      )
    }
    if (args[0] === "remote" && args[1] === "get-url") return Promise.resolve(state.url)
    throw new Error(`Unexpected Git operation: ${args.join(" ")}`)
  })
  spyOn(git, "getRemoteTrackingHead").mockImplementation(() => Promise.resolve(state.remote))
  spyOn(background, "detectBackgroundPush").mockResolvedValue(false)
  const cooling = spyOn(cooldown, "isPushCooldownActive").mockResolvedValue(false)
  spyOn(cooldown, "markPushPrompted").mockResolvedValue(undefined)
  spyOn(checklist, "resolveShipChecklistContext").mockResolvedValue({
    cwd: state.cwd,
    sessionId: input.session_id,
    deliveryOnly: true,
    gates: { git: true, ci: true, issues: false },
  })
  const hosted = spyOn(ci, "collectCiWorkflow").mockResolvedValue(null)
  const create = spyOn(taskIo, "createSessionTask").mockResolvedValue(undefined)
  const settle = spyOn(taskIo, "completeSessionTask").mockResolvedValue(true)
  const merge = spyOn(plan, "mergeActionPlanIntoTasks").mockResolvedValue(0)
  return { state, input, queries, cooling, hosted, create, settle, merge }
}

async function report(input: ReturnType<typeof setup>["input"]) {
  const first = await collectGitWorkflowStop(input, true)
  if (first.kind !== "block" || !first.action) throw new Error("Expected a review")
  const prompt = renderStopAction(first.action)
  expect(prompt).toContain("/push")
  const marker = prompt.match(/Push blocked [^\s]+ because /)?.[0]
  expect(marker).toBeDefined()
  return `${marker}the user prohibited publication of the first commit.`
}

async function expectFreshReview(
  { state, cooling }: ReturnType<typeof setup>,
  held: Parameters<typeof evaluateStopGitStatus>[0]
) {
  const original = { ...state }
  cooling.mockResolvedValue(true)
  const moved = `${state.base.slice(0, -1)}c`
  for (const delta of [
    { head: `${state.head.slice(0, -1)}d` },
    { base: moved, remote: moved },
    { head: "e".repeat(40), ahead: 6 },
    { remote: moved },
    { remote: "" },
    { base: "" },
    { url: "https://example.org/other/app.git" },
    { upstream: "origin/release" },
    { cwd: "/fixture/another" },
    { branch: "release" },
  ]) {
    Object.assign(state, original, delta)
    expect(await evaluateStopGitStatus({ ...held, cwd: state.cwd })).toHaveProperty(
      "decision",
      "block"
    )
  }
  Object.assign(state, original)
  expect(await evaluateStopGitStatus({ ...held, session_id: "other" })).toHaveProperty(
    "decision",
    "block"
  )
}

describe("blocked push handoff (#1061)", () => {
  test("keeps the reviewed commits pending on repeated stops without opening a push task", async () => {
    const { input, create, merge, settle, queries, cooling } = setup()
    const held = { ...input, last_assistant_message: await report(input) }
    expect(await evaluateStopGitStatus(input)).toHaveProperty("decision", "block")
    expect(create).not.toHaveBeenCalled()
    await evaluateStopShipChecklist(input)
    expect(merge).not.toHaveBeenCalled()
    cooling.mockResolvedValue(true)
    for (const stop of [evaluateStopGitStatus, evaluateStopShipChecklist, evaluateStopGitStatus]) {
      const output = await stop(held)
      expect(output).not.toHaveProperty("decision")
      expect(output).toMatchObject({
        systemMessage: expect.stringContaining("5 unpublished commits"),
      })
      expect(JSON.stringify(output)).not.toMatch(/\/push|delivered|passed/)
    }
    expect(settle.mock.calls[0]?.[2].evidence).toContain("5 unpublished commits")
    expect(queries.mock.calls.every(([args]) => ["rev-parse", "remote"].includes(args[0]!))).toBe(
      true
    )
  })

  test("requires review if either full tip or the target changes, even during cooldown", async () => {
    const fixture = setup()
    await expectFreshReview(fixture, {
      ...fixture.input,
      last_assistant_message: await report(fixture.input),
    })
  })

  test("only an explicit assistant handoff can acknowledge the range", async () => {
    const { input } = setup()
    const text = await report(input)
    const path = join(await tmp.create(), "transcript.jsonl")
    const payload = { ...input, transcript_path: path }
    const check = async (entry: object) => {
      await Bun.write(path, JSON.stringify(entry))
      return await collectGitWorkflowStop(payload, true)
    }
    const message = { content: [{ type: "text", text }] }
    expect((await check({ type: "user", message })).kind).toBe("block")
    expect((await check({ type: "assistant", message })).kind).toBe("ok")
    expect(
      (
        await check({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        })
      ).kind
    ).toBe("ok")
    for (const line of [
      "Push blocked",
      text.split(" because")[0],
      text.replace(/because .+/, "because …"),
    ]) {
      expect(
        (await collectGitWorkflowStop({ ...input, last_assistant_message: line }, true)).kind
      ).toBe("block")
    }
  })

  test("the checklist keeps independent CI failures and never records a successful delivery", async () => {
    const { input, hosted, settle } = setup()
    const held = { ...input, last_assistant_message: await report(input) }
    hosted.mockResolvedValue({ kind: "ci", summary: "Tests failed.", planSteps: ["Inspect CI."] })
    const output = await evaluateStopShipChecklist(held)
    expect(output).toMatchObject({
      decision: "block",
      reason: expect.stringContaining("Tests failed."),
    })
    expect(JSON.stringify(output)).toContain("5 unpublished commits")
    expect(JSON.stringify(output)).not.toContain("/push")
    expect(settle).not.toHaveBeenCalled()
  })
})

const issueUrl = "https://github.com/mherod/swiz/issues/1234"

async function filedPush(hook: string) {
  const fixture = setup()
  const first = await collectGitWorkflowStop(fixture.input, true)
  if (first.kind !== "block" || !first.action) throw new Error("Expected a push")
  const prompt = offerStopReport(renderStopAction(first.action), hook)
  expect(prompt).toContain(hook)
  const path = join(await tmp.create(), "reports.jsonl")
  const feedback = {
    type: "user",
    isMeta: true,
    message: { content: `Stop hook feedback:\n${prompt}` },
  }
  const command = `gh issue create -R mherod/swiz --title "${hook}: held push"`
  const call = { type: "tool_use", name: "Bash", id: "file", input: { command } }
  const result = { type: "tool_result", tool_use_id: "file", content: issueUrl }
  const entries = [
    feedback,
    { type: "assistant", message: { content: [call] } },
    { type: "user", message: { content: [result] } },
  ]
  const write = (lines: object[]) => Bun.write(path, lines.map((s) => JSON.stringify(s)).join("\n"))
  await write(entries)
  return {
    ...fixture,
    input: { ...fixture.input, transcript_path: path },
    write,
    entries,
    result,
    prompt,
  }
}

describe("one report for a held push (#1062)", () => {
  test.each(["stop-git-status", "stop-ship-checklist"])(
    "shares a verified %s report in either order without claiming delivery",
    async (hook) => {
      const { input, cooling, settle, merge, create } = await filedPush(hook)
      const gitFirst = hook === "stop-git-status"
      const first = gitFirst ? evaluateStopGitStatus : evaluateStopShipChecklist
      const other = gitFirst ? evaluateStopShipChecklist : evaluateStopGitStatus
      cooling.mockResolvedValue(true)
      for (const stop of [first, other, first]) {
        const result = await stop(input)
        expect(result).not.toHaveProperty("decision")
        expect(result).toHaveProperty(
          "systemMessage",
          expect.stringContaining("5 unpublished commits")
        )
        expect(result).toHaveProperty("systemMessage", expect.stringContaining(issueUrl))
        expect(JSON.stringify(result)).not.toMatch(/\/push|issue titled|delivered|passed/)
      }
      expect(merge).not.toHaveBeenCalled()
      expect(create).not.toHaveBeenCalled()
      expect(settle.mock.calls[0]?.[2].evidence).toContain("5 unpublished commits")
    }
  )

  test("rechecks either tip, the target, the checkout and the session", async () => {
    const fixture = await filedPush("stop-ship-checklist")
    await expectFreshReview(fixture, fixture.input)
  })

  test("a nested creation covers the same held push without completing delivery (#1074)", async () => {
    const { input, write, prompt, hosted, create, merge, state } =
      await filedPush("stop-ship-checklist")
    const title = "stop-ship-checklist: held push"
    const url = "https://github.com/mherod/swiz/issues/1073"
    const args = { repository_full_name: "mherod/swiz", title }
    const code = `text((await tools.mcp__codex_apps__github_create_issue(${JSON.stringify(args)})).structuredContent)`
    const issue = { url, title, issue_number: 1073, state: "open" }
    const item = (payload: object) => ({ type: "response_item", payload })
    await write([
      item({
        type: "message",
        role: "user",
        content: [{ text: `<hook_prompt hook_run_id="one">${prompt}</hook_prompt>` }],
      }),
      item({ type: "custom_tool_call", name: "exec", call_id: "write", input: code }),
      item({
        type: "custom_tool_call_output",
        call_id: "write",
        output: JSON.stringify({ issue, title, url }),
      }),
    ])
    for (const stop of [evaluateStopGitStatus, evaluateStopShipChecklist]) {
      const result = await stop(input)
      expect(result).not.toHaveProperty("decision")
      expect(result).toHaveProperty(
        "systemMessage",
        expect.stringContaining("5 unpublished commits")
      )
      expect(result).toHaveProperty("systemMessage", expect.stringContaining(url))
      expect(JSON.stringify(result)).not.toMatch(/\/push|issue titled|delivered|passed/)
    }
    expect(create).not.toHaveBeenCalled()
    expect(merge).not.toHaveBeenCalled()
    hosted.mockResolvedValue({ kind: "ci", summary: "Tests failed.", planSteps: ["Inspect CI."] })
    const next = await evaluateStopShipChecklist(input)
    expect(next).toHaveProperty("decision", "block")
    expect(next).toHaveProperty("reason", expect.stringContaining("Tests failed."))
    state.head = "c".repeat(40)
    expect(await evaluateStopGitStatus(input)).toHaveProperty("decision", "block")
  })

  test("requires the push prompt and a successful matching filing", async () => {
    const { input, write, entries, result } = await filedPush("stop-git-status")
    for (const lines of [
      entries.slice(1),
      entries.slice(0, 2),
      [entries[0]!, { type: "assistant", message: { content: issueUrl } }],
      [
        ...entries.slice(0, 2),
        { type: "user", message: { content: [{ ...result, tool_use_id: "other" }] } },
      ],
      [
        ...entries.slice(0, 2),
        {
          type: "user",
          message: { content: [{ ...result, content: "https://github.com/other/app/issues/9" }] },
        },
      ],
      [
        ...entries.slice(0, 2),
        { type: "user", message: { content: [{ ...result, is_error: true }] } },
      ],
    ]) {
      await write(lines)
      expect(await evaluateStopShipChecklist(input)).toHaveProperty("decision", "block")
    }
  })

  test("retains the independent checklist failure beside the pending count", async () => {
    const { input, hosted, settle } = await filedPush("stop-ship-checklist")
    hosted.mockResolvedValue({ kind: "ci", summary: "Tests failed.", planSteps: ["Inspect CI."] })
    const result = await evaluateStopShipChecklist(input)
    expect(result).toHaveProperty("decision", "block")
    expect(result).toHaveProperty("reason", expect.stringContaining("Tests failed."))
    expect(result).toHaveProperty("reason", expect.stringContaining("5 unpublished commits"))
    expect(JSON.stringify(result)).not.toContain("/push")
    expect(settle).not.toHaveBeenCalled()
  })
})
