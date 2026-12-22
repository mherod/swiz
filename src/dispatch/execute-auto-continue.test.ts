import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import stopGitStatus from "../../hooks/stop-git-status.ts"
import { resolveShipChecklistContext } from "../../hooks/stop-ship-checklist/context.ts"
import stopShipChecklist from "../../hooks/stop-ship-checklist.ts"
import { IssueStore } from "../issue-store.ts"
import { bundledHookManifest, hookIdentifier } from "../manifest.ts"
import type { SwizHook } from "../SwizHook.ts"
import { canonicalClaimPath, fileClaimProjectKey } from "../session-file-claims.ts"
import {
  getSwizSettingsPath,
  invalidateSettingsCache,
  readSwizSettings,
  writeSwizSettings,
} from "../settings.ts"
import * as taskIo from "../utils/session-task-io.ts"
import {
  acquireEnvLock,
  neutralAgentEnv,
  releaseEnvLockFn,
  useTempDir,
} from "../utils/test-utils.ts"
import { executeDispatch } from "./execute.ts"

const tempDirs = useTempDir("swiz-stop-auto-continue-")
let originalHome: string | undefined
let originalCapture: string | undefined
let home: string
let project: string

async function fixtureGit(...args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd: project, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  if (await proc.exited) throw new Error(`Fixture git ${args.join(" ")}: ${stderr || stdout}`)
}

async function runStopCli(
  sessionId = crypto.randomUUID(),
  standalone = false,
  extra: Record<string, unknown> = {}
): Promise<Record<string, any>> {
  const proc = Bun.spawn(
    standalone
      ? [process.execPath, join(import.meta.dir, "../../hooks/stop-git-status.ts")]
      : [process.execPath, join(import.meta.dir, "../../index.ts"), "dispatch", "stop", "Stop"],
    {
      cwd: project,
      env: neutralAgentEnv({
        CLAUDECODE: "1",
        HOME: home,
        SWIZ_DIRECT: "1",
        SWIZ_NO_DAEMON: "1",
        AI_TEST_NO_BACKEND: "1",
      }),
      stdin: new Response(JSON.stringify({ cwd: project, session_id: sessionId, ...extra })),
      stdout: "pipe",
      stderr: "pipe",
    }
  )
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  expect(await proc.exited).toBe(0)
  expect(stderr).not.toContain("Dispatch failed")
  return JSON.parse(stdout.trim())
}

beforeEach(async () => {
  await acquireEnvLock()
  originalHome = process.env.HOME
  originalCapture = process.env.SWIZ_CAPTURE_INCOMING
  home = await tempDirs.create()
  project = await tempDirs.create()
  process.env.HOME = home
  process.env.SWIZ_CAPTURE_INCOMING = "0"
})

afterEach(() => {
  const path = getSwizSettingsPath(home)
  if (path) invalidateSettingsCache(path)
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalCapture === undefined) delete process.env.SWIZ_CAPTURE_INCOMING
  else process.env.SWIZ_CAPTURE_INCOMING = originalCapture
  releaseEnvLockFn()
})

test("CLI prioritizes dirty work over the task queue and reassesses once clean", async () => {
  const session = crypto.randomUUID()
  const defaults = await readSwizSettings({ home })
  const disabledHooks = bundledHookManifest
    .filter((group) => group.event === "stop")
    .flatMap((group) => group.hooks.map(hookIdentifier))
    .filter((name) => !["stop-incomplete-tasks.ts", "stop-git-status.ts"].includes(name))
  await writeSwizSettings(
    {
      ...defaults,
      autoContinue: true,
      gitStatusGate: true,
      autoSteer: false,
      humaniseHookContext: false,
      disabledHooks,
    },
    { home }
  )
  for (const [id, subject, status] of [
    ["1", "Verify offline export", "in_progress"],
    ["2", "Check the backlog", "pending"],
  ] as const) {
    await Bun.write(
      join(home, ".claude", "tasks", session, `${id}.json`),
      JSON.stringify({ id, subject, description: "", status, blocks: [], blockedBy: [] })
    )
  }
  const tasks = await runStopCli(session)
  expect(tasks.decision).toBe("block")
  expect(tasks.reason).toContain("Task #1 is incomplete — Verify offline export")
  expect(tasks.reason).not.toContain("backlog")

  await fixtureGit("init", "-b", "main")
  await fixtureGit("config", "user.name", "Test User")
  await fixtureGit("config", "user.email", "test@example.com")
  await fixtureGit("commit", "--allow-empty", "-m", "initial")
  await Bun.write(join(project, "export.ts"), "export const pending = true\n")
  const dirty = await runStopCli(session)
  expect(dirty.decision).toBe("block")
  expect(dirty.reason).toContain("export.ts")
  expect(dirty.reason).not.toContain("Task #")
  expect(dirty.systemMessage).toBe(dirty.reason)
  const direct = await runStopCli(session, true)
  expect(direct.reason).toBe(dirty.reason)
  expect(direct._stopActions).toBeUndefined()

  await fixtureGit("add", "export.ts")
  await fixtureGit("commit", "-m", "export")
  const clean = await runStopCli(session)
  expect(clean.decision).toBe("block")
  expect(clean.reason).toBe(tasks.reason)
}, 15000)

describe("git stop gate without auto-continue", () => {
  test("CLI blocks dirty work but allows stopping after committing without pushing", async () => {
    const defaults = await readSwizSettings({ home })
    await writeSwizSettings({ ...defaults, autoContinue: false, gitStatusGate: true }, { home })
    await fixtureGit("init", "-b", "main")
    await fixtureGit("config", "user.name", "Test User")
    await fixtureGit("config", "user.email", "test@example.com")
    await fixtureGit("commit", "--allow-empty", "-m", "initial")
    const remote = await tempDirs.create()
    await fixtureGit("init", "--bare", remote)
    await fixtureGit("remote", "add", "origin", remote)
    await fixtureGit("push", "-u", "origin", "main")
    await Bun.write(join(project, "uncommitted.ts"), "export const pending = true\n")

    const result = await runStopCli()
    expect(result.decision).toBe("block")
    expect(result.reason).toContain("Uncommitted changes detected")
    expect(result.reason).toContain("uncommitted.ts")
    expect(result.reason).not.toMatch(/push|pull|publish/i)

    await fixtureGit("add", "uncommitted.ts")
    await fixtureGit("commit", "-m", "local work")
    const committed = await runStopCli()
    expect(committed.decision).toBeUndefined()
    expect(committed.reason).not.toMatch(/push|pull|publish/i)

    const createTask = spyOn(taskIo, "createSessionTask").mockResolvedValue(undefined)
    try {
      await writeSwizSettings(
        { ...defaults, autoContinue: false, idleDeliveryMinutes: 5 },
        { home }
      )
      for (const seconds of [300, 0]) {
        const idle = await executeDispatch({
          canonicalEvent: "stop",
          hookEventName: "Stop",
          payloadStr: JSON.stringify({ cwd: project, session_id: crypto.randomUUID() }),
          manifestProvider: async () => [{ event: "stop", hooks: [{ hook: stopGitStatus }] }],
          replayPendingMutations: async () => {},
          idleSecondsProvider: async () => seconds,
          daemonContext: true,
        })
        expect(idle.response.decision).toBe(seconds === 300 ? "block" : undefined)
        if (seconds === 300) expect(idle.response.reason).toMatch(/push|publish/i)
      }
      // Explicit auto-continue still enables the normal workflow.
      await writeSwizSettings({ ...defaults, autoContinue: true, gitStatusGate: true }, { home })
      const enabled = await executeDispatch({
        canonicalEvent: "stop",
        hookEventName: "Stop",
        payloadStr: JSON.stringify({ cwd: project, session_id: crypto.randomUUID() }),
        manifestProvider: async () => [{ event: "stop", hooks: [{ hook: stopGitStatus }] }],
        replayPendingMutations: async () => {},
        daemonContext: true,
      })
      expect(enabled.response.decision).toBe("block")
      expect(enabled.response.reason).toMatch(/push|publish/i)
    } finally {
      createTask.mockRestore()
    }
  })

  for (const scenario of [
    { name: "blocks dirty work with global auto-continue disabled", autoContinue: false },
    {
      name: "blocks dirty work with project auto-continue disabled",
      autoContinue: true,
      projectAutoContinue: false,
    },
    { name: "allows clean work", autoContinue: false, clean: true },
    { name: "continues other work once Git is clean", autoContinue: true, clean: true },
    { name: "respects a disabled git status gate", autoContinue: false, gitStatusGate: false },
    { name: "respects a disabled git status hook", autoContinue: false, disabled: true },
    { name: "retains all stop hooks when auto-continue is enabled", autoContinue: true },
    {
      name: "retains all stop hooks when the project enables auto-continue",
      autoContinue: false,
      projectAutoContinue: true,
    },
  ]) {
    test(scenario.name, async () => {
      const defaults = await readSwizSettings({ home })
      await writeSwizSettings(
        {
          ...defaults,
          autoContinue: scenario.autoContinue,
          gitStatusGate: scenario.gitStatusGate ?? true,
          disabledHooks: scenario.disabled ? ["stop-git-status.ts"] : [],
        },
        { home }
      )
      if (scenario.projectAutoContinue !== undefined) {
        await Bun.write(
          join(project, ".swiz", "config.json"),
          JSON.stringify({ autoContinue: scenario.projectAutoContinue })
        )
      }

      const ran: string[] = []
      const gitHook: SwizHook = {
        ...stopGitStatus,
        run: () => {
          ran.push("git")
          return scenario.clean
            ? {}
            : { decision: "block", reason: "Uncommitted changes detected. Run /commit." }
        },
      }
      const otherHook: SwizHook = {
        name: "test-other-stop-hook",
        event: "stop",
        run: () => {
          ran.push("other")
          return { decision: "block", reason: "Continue with another issue." }
        },
      }

      const result = await executeDispatch({
        canonicalEvent: "stop",
        hookEventName: "Stop",
        settingsHomeOverride: home,
        payloadStr: JSON.stringify({ cwd: project, session_id: crypto.randomUUID() }),
        repositoryCapabilityProvider: async () => ({
          canonicalRoot: project,
          repoKey: project,
          isRepo: true,
          repoSlug: null,
          hasGhCli: false,
          resolvedAt: Date.now(),
        }),
        manifestProvider: async () => [
          { event: "stop", hooks: [{ hook: otherHook }, { hook: gitHook }] },
        ],
        replayPendingMutations: async () => {},
        daemonContext: true,
      })

      const autoContinue = scenario.projectAutoContinue ?? scenario.autoContinue
      const gitEnabled = scenario.gitStatusGate !== false && !scenario.disabled
      expect(ran.includes("git")).toBe(gitEnabled)
      expect(ran.includes("other")).toBe(autoContinue)
      expect(result.timing.hookCount).toBe(Number(gitEnabled) + Number(autoContinue))
      if (gitEnabled && !scenario.clean) {
        expect(result.response.decision).toBe("block")
        expect(result.response.reason).toContain("Uncommitted changes detected")
        expect(result.response.reason).toContain("/commit")
        expect(result.response.reason).not.toContain("another issue")
        expect(result.response.systemMessage).toBe(result.response.reason)
      } else if (autoContinue) {
        expect(result.response.decision).toBe("block")
        expect(result.response.reason).toContain("Continue with another issue")
      } else {
        expect(result.response.decision).toBeUndefined()
        expect(result.response.continue).toBe(true)
      }
    })
  }
})

test("with auto-continue off, blocks on the session's unpushed commit until a task is running", async () => {
  const session = crypto.randomUUID()
  const defaults = await readSwizSettings({ home })
  await writeSwizSettings(
    { ...defaults, autoContinue: false, gitStatusGate: true, autoSteer: false, ci: false },
    { home }
  )
  const remote = await tempDirs.create()
  await fixtureGit("init", "--bare", remote)
  await fixtureGit("init", "-b", "main")
  await fixtureGit("config", "user.name", "Test User")
  await fixtureGit("config", "user.email", "test@example.com")
  await fixtureGit("commit", "--allow-empty", "-m", "initial")
  await fixtureGit("remote", "add", "origin", remote)
  await fixtureGit("push", "-u", "origin", "main")
  await Bun.write(join(project, "export.ts"), "export const done = true\n")
  await fixtureGit("add", "export.ts")
  await fixtureGit("commit", "-m", "export")

  // Without an edit record the commit is not this session's to deliver.
  expect((await runStopCli(session)).decision).toBeUndefined()

  const store = new IssueStore(join(home, ".swiz", "issues.db"))
  store.recordSessionEdit(
    fileClaimProjectKey(project),
    session,
    canonicalClaimPath(join(project, "export.ts")),
    Date.now()
  )
  store.close()
  const blocked = await runStopCli(session)
  expect(blocked.decision).toBe("block")
  expect(blocked.reason).toMatch(/push/i)

  const running = { background_tasks: [{ id: "b1", type: "shell", status: "running" }] }
  expect((await runStopCli(session, false, running)).decision).toBeUndefined()

  await fixtureGit("push", "origin", "main")
  expect((await runStopCli(session)).decision).toBeUndefined()
}, 20000)

describe("idle delivery stop selection", () => {
  for (const daemonContext of [false, true]) {
    for (const sample of [null, 0, 299.999, 300, 600]) {
      test(`delivery scope for ${sample}s idle (daemon=${daemonContext})`, async () => {
        const defaults = await readSwizSettings({ home })
        await writeSwizSettings(
          {
            ...defaults,
            autoContinue: false,
            idleDeliveryMinutes: 5,
            gitStatusGate: true,
            ci: true,
            personalRepoIssuesGate: true,
          },
          { home }
        )
        const ran: string[] = []
        const delivery = sample !== null && sample >= 300
        const gitHook: SwizHook = {
          ...stopGitStatus,
          run: (input) => {
            ran.push("git")
            expect(input._stopContinuationMode).toBe(delivery ? "delivery" : "commit")
            return {}
          },
        }
        const shipHook: SwizHook = {
          ...stopShipChecklist,
          run: async (input) => {
            ran.push("ship")
            const context = await resolveShipChecklistContext(input)
            expect(context?.gates).toEqual({ git: true, ci: true, issues: false })
            expect(context?.deliveryOnly).toBe(true)
            return { decision: "block", reason: "Verify CI on main" }
          },
        }
        const issueHook: SwizHook = {
          name: "test-issue-work",
          event: "stop",
          run: () => {
            ran.push("issues")
            return { decision: "block", reason: "Pick another issue" }
          },
        }
        const result = await executeDispatch({
          canonicalEvent: "stop",
          hookEventName: "Stop",
          daemonContext,
          payloadStr: JSON.stringify({ cwd: project, _stopContinuationMode: "all" }),
          idleSecondsProvider: async () => sample,
          repositoryCapabilityProvider: async () => ({
            canonicalRoot: project,
            repoKey: project,
            isRepo: true,
            repoSlug: null,
            hasGhCli: false,
            resolvedAt: Date.now(),
          }),
          manifestProvider: async () => [
            { event: "stop", hooks: [{ hook: gitHook }, { hook: shipHook }, { hook: issueHook }] },
          ],
          replayPendingMutations: async () => {},
        })
        const runGithubChecks = delivery && daemonContext
        expect(ran).toEqual(runGithubChecks ? ["git", "ship"] : ["git"])
        expect(result.response.decision).toBe(runGithubChecks ? "block" : undefined)
        expect(result.response.reason).not.toContain("another issue")
      })
    }
  }
})
