import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { join } from "node:path"
import * as actionPlan from "../../src/action-plan.ts"
import { normalizeStopDispatchResponseInPlace } from "../../src/dispatch/stop-response.ts"
import { hookOutputSchema, stopHookOutputSchema } from "../../src/schemas.ts"
import * as taskResolver from "../../src/tasks/task-resolver.ts"
import * as gitUtils from "../../src/utils/git-utils.ts"
import * as ownership from "../../src/utils/session-file-ownership.ts"
import * as taskIo from "../../src/utils/session-task-io.ts"
import { useTempDir } from "../../src/utils/test-utils.ts"
import * as ciWorkflow from "../stop-ship-checklist/ci-workflow.ts"
import * as shipContext from "../stop-ship-checklist/context.ts"
import {
  collectShipChecklistStopParsed,
  evaluateStopShipChecklist,
} from "../stop-ship-checklist/evaluate.ts"
import * as background from "./background-push-detector.ts"
import { collectGitWorkflowStop, evaluateStopGitStatus } from "./evaluate.ts"
import * as cooldown from "./push-cooldown-validator.ts"

const temp = useTempDir("swiz-peer-stop-")
const readStatus = gitUtils.getGitStatusV2
const status = spyOn(gitUtils, "getGitStatusV2")
const discover = spyOn(ownership, "resolveSessionFileOwnershipResult")
const backgroundPush = spyOn(background, "detectBackgroundPush")
const pushCooldown = spyOn(cooldown, "isPushCooldownActive")
spyOn(cooldown, "markPushPrompted").mockResolvedValue(undefined)
const createTask = spyOn(taskIo, "createSessionTask").mockResolvedValue(undefined)
spyOn(taskIo, "completeSessionTask").mockResolvedValue(true)
spyOn(taskResolver, "getSessionIdsForProject").mockResolvedValue(new Set(["self"]))
spyOn(actionPlan, "mergeActionPlanIntoTasks").mockResolvedValue(0)
const checklistContext = spyOn(shipContext, "resolveShipChecklistContext")
const ci = spyOn(ciWorkflow, "collectCiWorkflow")

let cwd: string
let snapshot: gitUtils.GitStatusV2
const input = () => ({
  cwd,
  session_id: "self",
  _effectiveSettings: { collaborationMode: "solo", pushCooldownMinutes: 0, trunkMode: true },
})

async function git(args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  if (await proc.exited) throw new Error(err)
  return out.trim()
}

beforeEach(async () => {
  cwd = await temp.create()
  await git(["init", "-b", "main"])
  await git(["config", "user.email", "test@example.com"])
  await git(["config", "user.name", "Test User"])
  await git(["commit", "--allow-empty", "-m", "initial"])
  await Bun.write(join(cwd, "peer.ts"), "peer work\n")
  const current = await readStatus(cwd)
  if (!current) throw new Error("missing fixture status")
  snapshot = current
  status.mockReset().mockImplementation(() => Promise.resolve(snapshot))
  discover.mockReset().mockResolvedValue({
    known: true,
    ownership: { editedByUs: [], editedByOthers: ["peer.ts"], unattributed: [] },
  })
  backgroundPush.mockReset().mockResolvedValue(false)
  pushCooldown.mockReset().mockResolvedValue(false)
  checklistContext.mockReset().mockResolvedValue({
    cwd,
    sessionId: "self",
    gates: { git: true, ci: true, issues: false },
  })
  ci.mockReset().mockResolvedValue(null)
  createTask.mockClear()
})
afterAll(() => mock.restore())

describe("peer-owned stop exemption", () => {
  test("idle delivery does not block for a clean branch that only needs pulling", async () => {
    snapshot = { ...snapshot, ahead: 0, behind: 1, upstream: "origin/main", total: 0, lines: [] }
    const payload = { ...input(), _stopContinuationMode: "delivery" }
    expect((await collectGitWorkflowStop(payload, true)).kind).toBe("ok")
    expect(hookOutputSchema.parse(await evaluateStopGitStatus(payload)).decision).toBeUndefined()
  })

  test("idle delivery ignores detached worktree repair without local delivery work", async () => {
    await git(["switch", "--detach", "HEAD"])
    snapshot = { ...snapshot, branch: "(detached)", total: 0, lines: [] }
    const payload = { ...input(), _stopContinuationMode: "delivery" }
    expect((await collectGitWorkflowStop(payload, true)).kind).toBe("ok")
    expect(hookOutputSchema.parse(await evaluateStopGitStatus(payload)).decision).toBeUndefined()
  })

  for (const remoteState of [
    { ahead: 1, behind: 0, upstream: "origin/main", upstreamGone: false },
    { ahead: 0, behind: 1, upstream: "origin/main", upstreamGone: false },
    { ahead: 1, behind: 1, upstream: "origin/main", upstreamGone: false },
    { ahead: 0, behind: 0, upstream: "origin/main", upstreamGone: true },
    { ahead: 0, behind: 0, upstream: null, upstreamGone: false },
  ]) {
    test(`auto-continue off ignores clean remote state ${JSON.stringify(remoteState)}`, async () => {
      await git(["remote", "add", "origin", "https://example.com/test/repo.git"])
      snapshot = { ...snapshot, ...remoteState, total: 0, lines: [] }
      backgroundPush.mockResolvedValue(true)
      const payload = input()
      const output = hookOutputSchema.parse(
        await evaluateStopGitStatus({
          ...payload,
          _effectiveSettings: { ...payload._effectiveSettings, autoContinue: false },
        })
      )
      expect(output.decision).toBeUndefined()
      expect(JSON.stringify(output)).not.toMatch(/push|pull|publish/i)
      expect(backgroundPush).not.toHaveBeenCalled()
    })
  }

  test("auto-continue off preserves peer-only dirt without remote obligations", async () => {
    snapshot = { ...snapshot, ahead: 1, behind: 1, upstream: "origin/main" }
    const payload = input()
    const output = hookOutputSchema.parse(
      await evaluateStopGitStatus({
        ...payload,
        _effectiveSettings: { ...payload._effectiveSettings, autoContinue: false },
      })
    )
    expect(output.decision).toBeUndefined()
    expect(output.systemMessage).toContain("peer.ts")
    expect(JSON.stringify(output)).not.toMatch(/push|pull|publish/i)
  })

  test("auto-continue off asks only for a commit when dirty and diverged", async () => {
    snapshot = { ...snapshot, ahead: 1, behind: 1, upstream: "origin/main" }
    discover.mockResolvedValue({
      known: true,
      ownership: { editedByUs: ["peer.ts"], editedByOthers: [], unattributed: [] },
    })
    const payload = input()
    const output = hookOutputSchema.parse(
      await evaluateStopGitStatus({
        ...payload,
        _effectiveSettings: { ...payload._effectiveSettings, autoContinue: false },
      })
    )
    expect(output.decision).toBe("block")
    expect(output.reason).toContain("git commit")
    expect(output.reason).not.toMatch(/push|pull|publish|rebase/i)
  })

  test("allows collector and standalone stop while naming and preserving peer files", async () => {
    const before = await git(["status", "--porcelain=v2"])
    const collected = await collectGitWorkflowStop(input())
    const output = hookOutputSchema.parse(await evaluateStopGitStatus(input()))
    expect(collected.kind).toBe("ok")
    expect(output.decision).toBeUndefined()
    expect(output.systemMessage).toContain("peer.ts")
    normalizeStopDispatchResponseInPlace(output, "Stop")
    expect(stopHookOutputSchema.parse(output).decision).toBeUndefined()
    expect(output.reason).toContain("peer.ts")
    expect(await git(["status", "--porcelain=v2"])).toBe(before)
    expect(await Bun.file(join(cwd, "peer.ts")).text()).toBe("peer work\n")
  })

  for (const [name, result] of [
    [
      "own",
      { known: true, ownership: { editedByUs: ["peer.ts"], editedByOthers: [], unattributed: [] } },
    ],
    [
      "unattributed",
      { known: true, ownership: { editedByUs: [], editedByOthers: [], unattributed: ["peer.ts"] } },
    ],
    [
      "incomplete coverage",
      {
        known: true,
        ownership: { editedByUs: [], editedByOthers: ["another.ts"], unattributed: [] },
      },
    ],
    ["missing session", { known: false, reason: "missing-session" }],
    ["failed query", { known: false, reason: "query-failed" }],
  ] as const) {
    test(`${name} remains blocking`, async () => {
      discover.mockResolvedValue(structuredClone(result) as ownership.SessionFileOwnershipResult)
      expect((await collectGitWorkflowStop(input())).kind).toBe("block")
      const output = hookOutputSchema.parse(await evaluateStopGitStatus(input()))
      expect(output.decision).toBe("block")
      expect((await collectShipChecklistStopParsed(input()))?.blocked).toBe(true)
    })
  }

  for (const autoContinue of [false, true]) {
    for (const bucket of ["editedByUs", "unattributed"] as const) {
      test(`allows peer and ${bucket} changes with auto-continue=${autoContinue}`, async () => {
        await Bun.write(join(cwd, "mine.ts"), "my work\n")
        await git(["add", "--", "peer.ts"])
        const mixed = await readStatus(cwd)
        if (!mixed) throw new Error("missing mixed fixture status")
        snapshot = mixed
        discover.mockResolvedValue({
          known: true,
          ownership: {
            editedByUs: [],
            editedByOthers: ["peer.ts"],
            unattributed: [],
            [bucket]: ["mine.ts"],
          },
        })
        const base = input()
        const payload = {
          ...base,
          _effectiveSettings: { ...base._effectiveSettings, autoContinue },
        }
        const before = await git(["status", "--porcelain=v2"])
        expect((await collectGitWorkflowStop(payload)).kind).toBe("ok")
        const output = hookOutputSchema.parse(await evaluateStopGitStatus(payload))
        expect(output.decision).toBeUndefined()
        expect(output.systemMessage).toContain("peer.ts")
        expect(output.systemMessage).toContain("mine.ts")
        expect(output.systemMessage).not.toContain("Only other active sessions")
        expect(output.systemMessage).toContain("A commit is not required to stop")
        expect((await collectShipChecklistStopParsed(payload))?.blocked).toBe(false)
        expect(createTask).not.toHaveBeenCalled()
        expect(await git(["status", "--porcelain=v2"])).toBe(before)
        expect(await Bun.file(join(cwd, "peer.ts")).text()).toBe("peer work\n")
        expect(await Bun.file(join(cwd, "mine.ts")).text()).toBe("my work\n")
      })
    }
  }

  for (const counts of [
    { ahead: 1, behind: 0 },
    { ahead: 0, behind: 1 },
    { ahead: 1, behind: 1 },
  ]) {
    test(`preserves remote obligation ${JSON.stringify(counts)}`, async () => {
      snapshot = {
        ...snapshot,
        ...counts,
        upstream: "origin/main",
        total: 2,
        lines: ["peer.ts", "mine.ts"],
      }
      discover.mockResolvedValue({
        known: true,
        ownership: { editedByUs: ["mine.ts"], editedByOthers: ["peer.ts"], unattributed: [] },
      })
      expect((await collectGitWorkflowStop(input())).kind).toBe("block")
      const output = hookOutputSchema.parse(await evaluateStopGitStatus(input()))
      expect(output.decision).toBe("block")
      expect(output.reason).not.toContain("Commit your changes")
      expect(output.reason).not.toContain("git add")
      expect(output.reason).not.toContain("We should commit")
      expect(output.reason).toContain("A commit is not required to stop")
    })
  }

  for (const upstreamGone of [false, true]) {
    test(`preserves unresolved upstream (gone=${upstreamGone})`, async () => {
      await git(["remote", "add", "origin", "https://example.com/test/repo.git"])
      snapshot = { ...snapshot, upstream: upstreamGone ? "origin/main" : null, upstreamGone }
      const result = await collectGitWorkflowStop(input())
      expect(result.kind).toBe("block")
      expect(JSON.stringify(result)).toContain("upstream")
      expect(JSON.stringify(result)).not.toContain("git add")
    })
  }

  test("a peer hold keeps publication pending without an unfinishable task (#1063)", async () => {
    snapshot = { ...snapshot, ahead: 2, upstream: "origin/main" }
    for (const stop of [evaluateStopGitStatus, evaluateStopShipChecklist]) {
      const output = hookOutputSchema.parse(await stop(input()))
      expect(output.decision).toBeUndefined()
      expect(output.systemMessage).toContain("2 unpublished commits")
      expect(output.systemMessage).toContain("origin/main")
      expect(output.systemMessage).toContain("Leave peer files untouched")
      normalizeStopDispatchResponseInPlace(output, "Stop")
      expect(output.reason).toContain("2 unpublished commits")
      expect(output.reason).not.toMatch(/\/push|git add|git commit/)
    }
    expect(createTask).not.toHaveBeenCalled()
  })

  test("a peer cannot hide another Git blocker or an independent CI failure", async () => {
    snapshot = { ...snapshot, ahead: 1, upstream: "origin/main" }
    for (const extra of [{ behind: 1 }, { upstreamGone: true }, { branch: "other" }]) {
      const initial = snapshot
      snapshot = { ...initial, ...extra }
      expect((await collectGitWorkflowStop(input())).kind).toBe("block")
      snapshot = initial
    }
    ci.mockResolvedValue({ kind: "ci", summary: "CI failed.", planSteps: ["Inspect CI."] })
    const result = await collectShipChecklistStopParsed(input())
    expect(result?.blocked).toBe(true)
    expect(result?.steps.map((step) => step.kind)).toEqual(["ci"])
    expect(result?.context).toContain("1 unpublished commit")
  })

  test("an in-flight push blocks even during the prompt cooldown", async () => {
    snapshot = { ...snapshot, ahead: 1, upstream: "origin/main" }
    backgroundPush.mockResolvedValue(true)
    pushCooldown.mockResolvedValue(true)
    const output = hookOutputSchema.parse(await evaluateStopGitStatus(input()))
    expect(output.decision).toBe("block")
    expect(output.reason).toContain("currently running in the background")
    const composed = hookOutputSchema.parse(await evaluateStopShipChecklist(input()))
    expect(composed.decision).toBe("block")
    expect(composed.reason).toContain("currently running in the background")
  })

  test("peer dirt uses the existing cooldown when no push is running", async () => {
    snapshot = { ...snapshot, ahead: 1, upstream: "origin/main" }
    pushCooldown.mockResolvedValue(true)
    const output = hookOutputSchema.parse(await evaluateStopGitStatus(input()))
    expect(output.decision).toBeUndefined()
    expect(output.systemMessage).toContain("1 unpublished commit")
    expect(pushCooldown).toHaveBeenCalled()
  })

  test("a missing upstream still blocks during the push cooldown", async () => {
    snapshot = { ...snapshot, ahead: 1, upstream: "origin/main", upstreamGone: true }
    pushCooldown.mockResolvedValue(true)
    const output = hookOutputSchema.parse(await evaluateStopGitStatus(input()))
    expect(output.decision).toBe("block")
    expect(output.reason).toContain("upstream")
  })

  test("detached main worktree still blocks peer-only dirt", async () => {
    await git(["switch", "--detach", "HEAD"])
    const output = hookOutputSchema.parse(await evaluateStopGitStatus(input()))
    expect(output.decision).toBe("block")
    expect(output.reason).toContain("detached HEAD")
  })

  test("a composed checklist allows peer-only dirt and preserves its context", async () => {
    const collected = await collectShipChecklistStopParsed(input())
    const output = hookOutputSchema.parse(await evaluateStopShipChecklist(input()))
    expect(collected?.blocked).toBe(false)
    expect(output.decision).toBeUndefined()
    expect(output.systemMessage).toContain("peer.ts")
  })

  test("a composed checklist preserves the missing-cwd ownership hold", async () => {
    const payload = { ...input(), cwd: undefined }
    const result = await collectShipChecklistStopParsed(payload)
    expect(result?.blocked).toBe(true)
    expect(result?.steps.map((step) => step.kind)).toEqual(["git"])
    const output = hookOutputSchema.parse(await evaluateStopShipChecklist(payload))
    expect(output.decision).toBe("block")
    expect(output.reason).toContain("ownership")
  })

  test("a composed CI obligation remains blocking after the peer exemption", async () => {
    ci.mockResolvedValue({
      kind: "ci",
      summary: "CI still running.",
      planSteps: ["Wait for CI completion."],
    })
    const result = await collectShipChecklistStopParsed(input())
    expect(result?.blocked).toBe(true)
    expect(result?.steps.map((step) => step.kind)).toEqual(["ci"])
    const output = hookOutputSchema.parse(await evaluateStopShipChecklist(input()))
    expect(output.decision).toBe("block")
    expect(output.reason).toContain("CI still running")
    expect(output.reason).toContain("peer.ts")
  })
})
