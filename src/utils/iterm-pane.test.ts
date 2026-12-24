import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** Every script the code under test tried to run, and the answer it gets. */
let scripts: string[] = []
let scriptResult: { success: boolean; output?: string } = { success: true, output: "sent" }

await mock.module("applescript-node", () => ({
  createScript: () => {
    const parts: string[] = []
    const add =
      (name: string) =>
      (...args: unknown[]) => {
        parts.push([name, ...args].join(" "))
        return builder
      }
    const builder = {
      tell: add("tell"),
      tellTarget: add("tellTarget"),
      raw: add("raw"),
      delay: add("delay"),
      keystroke: add("keystroke"),
      activate: add("activate"),
      end: add("end"),
      toString: () => parts.join("\n"),
    }
    return builder
  },
  runScript: (script: unknown) => {
    scripts.push(String(script))
    return Promise.resolve(scriptResult)
  },
}))

import { evaluatePosttooluseAutoSteer } from "../../hooks/posttooluse-auto-steer.ts"
import { getAutoSteerStore, resetAutoSteerStore } from "../auto-steer-store.ts"
import { BlockingStrategy } from "../dispatch/blockingStrategy.ts"
import { deliverAutoSteer } from "./auto-steer-helpers.ts"
import { deliverToItermPane, findItermAxHelper, readHelperAnswer } from "./iterm-pane.ts"
import { detectDispatchTerminal, itermPaneId } from "./terminal-detection.ts"
import { acquireEnvLock, releaseEnvLockFn } from "./test-utils.ts"

const PANE = "0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0"
const SESSION = "session-iterm-pane"

interface HelperStep {
  stdout?: unknown
  exitCode?: number
  delayMs?: number
}

const READY: HelperStep = { stdout: { status: "ready" } }
const SENT: HelperStep = { stdout: { status: "ok", prompt: { outcome: "started" } } }
const REFUSED: HelperStep = {
  stdout: { status: "stopped", inputMayHaveBeenSent: false, error: "The prompt box holds a draft" },
  exitCode: 1,
}
const CUT_SHORT: HelperStep = {
  stdout: { status: "stopped", inputMayHaveBeenSent: true, error: "Interrupted" },
  exitCode: 1,
}

/** Stands in for iterm.mjs: records each call, then answers as the test planned. */
const HELPER_SOURCE = `
import { appendFileSync, readFileSync } from "node:fs"
const beside = (name) => new URL(name, import.meta.url)
const args = process.argv.slice(2)
appendFileSync(beside("calls.jsonl"), JSON.stringify(args) + "\\n")
const step = JSON.parse(readFileSync(beside("plan.json"), "utf8"))[args[0]] ?? {}
if (step.delayMs) await Bun.sleep(step.delayMs)
appendFileSync(beside("finished"), args[0] + "\\n")
console.log(typeof step.stdout === "string" ? step.stdout : JSON.stringify(step.stdout))
process.exitCode = step.exitCode ?? 0
`

let home: string
let originalHome: string | undefined

async function writeHelper(root: string, version: string): Promise<string> {
  const scriptsDir = join(root, "skills", "iterm-ax", "scripts")
  await mkdir(scriptsDir, { recursive: true })
  await Bun.write(join(root, "package.json"), JSON.stringify({ version }))
  await Bun.write(join(scriptsDir, "iterm.mjs"), HELPER_SOURCE)
  return scriptsDir
}

async function registerWithClaude(...roots: string[]): Promise<void> {
  await Bun.write(
    join(home, ".claude", "plugins", "installed_plugins.json"),
    JSON.stringify({
      plugins: { "iterm-ax@iterm-ax-plugin": roots.map((installPath) => ({ installPath })) },
    })
  )
}

async function installHelper(plan: { permissions?: HelperStep; prompt?: HelperStep }) {
  const root = join(home, "iterm-ax")
  const dir = await writeHelper(root, "0.1.9")
  await Bun.write(join(dir, "plan.json"), JSON.stringify({ permissions: READY, ...plan }))
  await registerWithClaude(root)
  return {
    calls: async (): Promise<string[][]> => {
      const file = Bun.file(join(dir, "calls.jsonl"))
      if (!(await file.exists())) return []
      const lines = (await file.text()).trim().split("\n")
      return lines.map((line) => JSON.parse(line) as string[])
    },
    finishedPath: join(dir, "finished"),
  }
}

function deliver(message: string, agentId: string | null = "claude") {
  return deliverToItermPane({
    paneId: PANE,
    message,
    escapedMessage: `escaped ${message}`,
    agentId,
  })
}

beforeEach(async () => {
  await acquireEnvLock()
  scripts = []
  scriptResult = { success: true, output: "sent" }
  originalHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), "swiz-iterm-pane-"))
  process.env.HOME = home
  resetAutoSteerStore()
})

afterEach(async () => {
  try {
    resetAutoSteerStore()
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    await rm(home, { recursive: true, force: true })
  } finally {
    releaseEnvLockFn()
  }
})

describe("iTerm pane id", () => {
  test("comes from ITERM_SESSION_ID without the part that goes stale", () => {
    expect(itermPaneId({ ITERM_SESSION_ID: `w0t1p0:${PANE}` })).toBe(PANE)
  })

  test.each([
    undefined,
    "",
    "w0t1p0",
    `w0t1p0:${PANE}" & (do shell script "id") & "`,
  ])("rejects %p, because the id goes into a script", (value) => {
    expect(itermPaneId({ ITERM_SESSION_ID: value })).toBeNull()
  })

  test("travels in the dispatch payload for iTerm2 only", () => {
    const env = { ITERM_SESSION_ID: `w0t1p0:${PANE}` }
    expect(detectDispatchTerminal({ ...env, TERM_PROGRAM: "iTerm.app" })).toEqual({
      app: "iterm2",
      name: "iTerm2",
      paneId: PANE,
    })
    // Another terminal opened from iTerm2 inherits the variable.
    expect(detectDispatchTerminal({ ...env, TERM_PROGRAM: "WezTerm" })).not.toHaveProperty("paneId")
  })
})

describe("findItermAxHelper", () => {
  test("finds nothing when iterm-ax is not installed", async () => {
    expect(await findItermAxHelper(home)).toBeNull()
  })

  test("ignores a release that cannot leave out the label", async () => {
    const root = join(home, "old")
    await writeHelper(root, "0.1.8")
    await registerWithClaude(root)
    expect(await findItermAxHelper(home)).toBeNull()
  })

  test("picks the newest copy across Claude Code and Codex", async () => {
    const claude = join(home, "claude-copy")
    const codexCache = join(home, ".codex", "plugins", "cache", "iterm-ax-plugin", "iterm-ax")
    await writeHelper(claude, "0.1.9")
    await writeHelper(join(codexCache, "0.1.5"), "0.1.5")
    const newest = await writeHelper(join(codexCache, "0.1.10"), "0.1.10")
    await registerWithClaude(claude)
    expect(await findItermAxHelper(home)).toBe(join(newest, "iterm.mjs"))
  })
})

describe("readHelperAnswer", () => {
  test.each([
    [SENT, "sent"],
    [REFUSED, "not-sent"],
    [CUT_SHORT, "uncertain"],
    [{ stdout: { status: "stopped", lock: { waitedMs: 1000 } }, exitCode: 1 }, "not-sent"],
    // The helper died part-way, so it cannot say whether it typed anything.
    [{ stdout: { status: "stopped", error: "no valid receipt" }, exitCode: 1 }, "uncertain"],
    [{ stdout: { status: "stopped", error: "Unknown option" }, exitCode: 2 }, null],
  ] as [HelperStep, string | null][])("reads %j as %p", ({ stdout, exitCode = 0 }, expected) => {
    expect(readHelperAnswer(JSON.stringify(stdout), exitCode) as string | null).toBe(expected)
  })

  test("treats no answer at all as uncertain", () => {
    expect(readHelperAnswer("", null)).toBe("uncertain")
  })
})

describe("deliverToItermPane", () => {
  test("gives Claude Code the message through the helper, unlabelled", async () => {
    const helper = await installHelper({ prompt: SENT })
    expect(await deliver("Run\tthe tests")).toBe("sent")
    const [ready, prompt] = await helper.calls()
    expect(ready?.[0]).toBe("permissions")
    expect(prompt?.[0]).toBe("prompt")
    expect(prompt).toContain("--no-label")
    expect(prompt).toContain(`--pane=p:${PANE}`)
    expect(prompt).toContain("--text=Run  the tests")
    expect(scripts).toEqual([])
  })

  test("never types over a draft by another route after a refusal", async () => {
    await installHelper({ prompt: REFUSED })
    expect(await deliver("Continue")).toBe("not-sent")
    expect(scripts).toEqual([])
  })

  test("never sends twice when the helper may have typed something", async () => {
    await installHelper({ prompt: CUT_SHORT })
    expect(await deliver("Continue")).toBe("uncertain")
    expect(scripts).toEqual([])
  })

  test.each([
    ["macOS has not given it access", { permissions: { stdout: {}, exitCode: 3 } }],
    ["it does not accept the text", { prompt: { stdout: {}, exitCode: 2 } }],
  ])("uses AppleScript for the same pane when %s", async (_reason, plan) => {
    await installHelper(plan)
    expect(await deliver("Continue")).toBe("sent")
    expect(scripts).toHaveLength(1)
    expect(scripts[0]).toContain(PANE)
    expect(scripts[0]).toContain("escaped Continue")
  })

  test("waits for another turn while the helper is compiling, and lets it finish", async () => {
    const helper = await installHelper({ permissions: { ...READY, delayMs: 2_600 }, prompt: SENT })
    expect(await deliver("Continue")).toBe("not-sent")
    expect(existsSync(helper.finishedPath)).toBe(false)
    expect((await helper.calls()).map(([operation]) => operation)).toEqual(["permissions"])
    expect(scripts).toEqual([])
    for (let i = 0; i < 40 && !existsSync(helper.finishedPath); i++) await Bun.sleep(50)
    expect(existsSync(helper.finishedPath)).toBe(true)
  })

  test("uses AppleScript for other agents, without bringing iTerm2 forward", async () => {
    const helper = await installHelper({ prompt: SENT })
    expect(await deliver("Continue", "codex")).toBe("sent")
    expect(await helper.calls()).toEqual([])
    expect(scripts).toHaveLength(1)
    expect(scripts[0]).toContain(PANE)
    expect(scripts[0]).not.toContain("activate")
    expect(scripts[0]).not.toContain("current session")
  })

  test.each([
    [{ success: true, output: "missing" }, "not-sent"],
    [{ success: false }, "uncertain"],
  ] as const)("reports %j from AppleScript as %p", async (result, expected) => {
    scriptResult = result
    expect(await deliver("Continue", null)).toBe(expected)
  })
})

describe("deliverAutoSteer", () => {
  test("still types into the focused session when the pane is unknown", async () => {
    expect(await deliverAutoSteer("Continue", "iterm2", { paneId: null })).toBe("sent")
    expect(scripts.join("\n")).toContain("current session of current window")
  })

  test("keeps an immediate message for the next turn when the pane refuses it", async () => {
    await installHelper({ prompt: REFUSED })
    await Bun.write(join(home, ".swiz", "settings.json"), JSON.stringify({ autoSteer: true }))
    const originalProgram = process.env.TERM_PROGRAM
    process.env.TERM_PROGRAM = "iTerm.app"
    try {
      const delivery = await deliverAutoSteer("Look at the failing check", "iterm2", {
        paneId: PANE,
        agentId: "claude",
        requeueOnForegroundDeferSessionId: SESSION,
      })
      expect(delivery).toBe("not-sent")
      expect(getAutoSteerStore().hasPending(SESSION, "next_turn")).toBe(true)
    } finally {
      if (originalProgram === undefined) delete process.env.TERM_PROGRAM
      else process.env.TERM_PROGRAM = originalProgram
    }
  })
})

const payload = {
  session_id: SESSION,
  _agent: "claude",
  _terminal: { app: "iterm2", name: "iTerm2", paneId: PANE },
  _effectiveSettings: { autoSteer: true },
}

describe("queued messages after a tool call", () => {
  test.each([
    ["sent", SENT, false],
    ["refused", REFUSED, true],
    ["cut short", CUT_SHORT, false],
  ] as const)("a message that was %s stays queued: %p", async (_name, prompt, queued) => {
    const helper = await installHelper({ prompt })
    getAutoSteerStore().enqueue(SESSION, "Continue", "next_turn")
    await evaluatePosttooluseAutoSteer({ ...payload, tool_name: "Read" })
    expect((await helper.calls()).at(-1)).toContain(`--pane=p:${PANE}`)
    expect(getAutoSteerStore().hasPending(SESSION, "next_turn")).toBe(queued)
  })
})

describe("stop dispatches", () => {
  let stopHookRuns = 0

  function stop() {
    stopHookRuns = 0
    return new BlockingStrategy().execute({
      filteredGroups: [
        {
          event: "stop",
          hooks: [
            {
              hook: {
                name: "stop-sentinel.ts",
                event: "stop",
                run: () => {
                  stopHookRuns++
                  return { decision: "block", reason: "Push your commit." }
                },
              },
            },
          ],
        },
      ],
      enrichedPayloadStr: JSON.stringify(payload),
      canonicalEvent: "stop",
      hookEventName: "Stop",
      cwd: home,
      agentId: "claude",
    })
  }

  test("a delivered message replaces the stop checks", async () => {
    await installHelper({ prompt: SENT })
    getAutoSteerStore().enqueue(SESSION, "One more thing", "on_session_stop")
    expect((await stop()).decision).not.toBe("block")
    expect(stopHookRuns).toBe(0)
    expect(getAutoSteerStore().hasPending(SESSION, "on_session_stop")).toBe(false)
  })

  test("a refused message stays queued and the stop checks still run", async () => {
    await installHelper({ prompt: REFUSED })
    getAutoSteerStore().enqueue(SESSION, "One more thing", "on_session_stop")
    expect((await stop()).decision).toBe("block")
    expect(stopHookRuns).toBe(1)
    expect(getAutoSteerStore().hasPending(SESSION, "on_session_stop")).toBe(true)
  })

  test.each([
    ["sent", SENT, false],
    ["refused", REFUSED, true],
    ["cut short", CUT_SHORT, true],
  ] as const)("a block whose reason was %s still blocks: %p", async (_name, prompt, blocks) => {
    await installHelper({ prompt })
    expect((await stop()).decision === "block").toBe(blocks)
    expect(stopHookRuns).toBe(1)
  })
})
