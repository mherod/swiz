import { describe, expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import * as debug from "../debug.ts"
import { type HookEntry, runEntry } from "../dispatch/engine.ts"
import * as filters from "../dispatch/filters.ts"
import {
  extractCwd,
  hookCooldownPath,
  isWithinCooldown,
  markHookCooldown,
} from "../dispatch/index.ts"
import { TMP_ROOT } from "../temp-paths.ts"

// Each test uses a unique cwd derived from the test name and PID to avoid
// shared sentinel paths between tests or across test-process runs.
const TEST_HOOK = "stop-test-cooldown.ts"

function uniqueCwd(label: string): string {
  return `/tmp/swiz-cooldown-test-${process.pid}-${label.replace(/\s+/g, "-")}`
}

describe("hookCooldownPath", () => {
  test("returns a sentinel path under TMP_ROOT", () => {
    const p = hookCooldownPath(TEST_HOOK, uniqueCwd("path"))
    expect(p).toStartWith(TMP_ROOT)
    expect(p).toMatch(/swiz-hook-cooldown-[0-9a-f]+\.timestamp$/)
  })

  test("same hook + cwd always produces same path", () => {
    const cwd = uniqueCwd("same")
    expect(hookCooldownPath(TEST_HOOK, cwd)).toBe(hookCooldownPath(TEST_HOOK, cwd))
  })

  test("different hook files produce different paths", () => {
    const cwd = uniqueCwd("diff-hook")
    expect(hookCooldownPath("hook-a.ts", cwd)).not.toBe(hookCooldownPath("hook-b.ts", cwd))
  })

  test("different cwds produce different paths for the same hook", () => {
    expect(hookCooldownPath(TEST_HOOK, "/repo/a")).not.toBe(hookCooldownPath(TEST_HOOK, "/repo/b"))
  })

  test("stable hash: known hook+cwd yields fixed path (regression for Bun.hash instability)", () => {
    const cwd = "/tmp/swiz-cooldown-golden"
    expect(hookCooldownPath(TEST_HOOK, cwd)).toBe(
      `${TMP_ROOT}/swiz-hook-cooldown-cb5998f7.timestamp`
    )
  })
})

describe("isWithinCooldown", () => {
  test("returns false when no sentinel file exists", async () => {
    expect(await isWithinCooldown(TEST_HOOK, 60, uniqueCwd("no-file"))).toBe(false)
  })

  test("returns true when sentinel is fresh", async () => {
    const cwd = uniqueCwd("fresh")
    const sentinelPath = hookCooldownPath(TEST_HOOK, cwd)
    await Bun.write(sentinelPath, String(Date.now()))
    expect(await isWithinCooldown(TEST_HOOK, 60, cwd)).toBe(true)
  })

  test("returns false when sentinel is older than the cooldown window", async () => {
    const cwd = uniqueCwd("older")
    const sentinelPath = hookCooldownPath(TEST_HOOK, cwd)
    const twoMinutesAgo = Date.now() - 2 * 60 * 1000
    await Bun.write(sentinelPath, String(twoMinutesAgo))
    // 60-second cooldown — sentinel is 2 minutes old, outside the window
    expect(await isWithinCooldown(TEST_HOOK, 60, cwd)).toBe(false)
  })

  test("returns true when sentinel is within the cooldown window", async () => {
    const cwd = uniqueCwd("within")
    const sentinelPath = hookCooldownPath(TEST_HOOK, cwd)
    const thirtySecondsAgo = Date.now() - 30 * 1000
    await Bun.write(sentinelPath, String(thirtySecondsAgo))
    // 60-second cooldown — sentinel is 30 seconds old, inside the window
    expect(await isWithinCooldown(TEST_HOOK, 60, cwd)).toBe(true)
  })

  test("returns false for corrupted sentinel content", async () => {
    const cwd = uniqueCwd("corrupt")
    const sentinelPath = hookCooldownPath(TEST_HOOK, cwd)
    await Bun.write(sentinelPath, "not-a-timestamp")
    expect(await isWithinCooldown(TEST_HOOK, 60, cwd)).toBe(false)
  })

  test("a 1-second cooldown expires immediately with a backdated sentinel", async () => {
    const cwd = uniqueCwd("expired")
    const sentinelPath = hookCooldownPath(TEST_HOOK, cwd)
    const twoSecondsAgo = Date.now() - 2000
    await Bun.write(sentinelPath, String(twoSecondsAgo))
    expect(await isWithinCooldown(TEST_HOOK, 1, cwd)).toBe(false)
  })
})

describe("markHookCooldown", () => {
  test("creates the sentinel file", async () => {
    const cwd = uniqueCwd("creates")
    const sentinelPath = hookCooldownPath(TEST_HOOK, cwd)
    expect(existsSync(sentinelPath)).toBe(false)
    await markHookCooldown(TEST_HOOK, cwd)
    expect(existsSync(sentinelPath)).toBe(true)
  })

  test("writes a recent epoch timestamp", async () => {
    const cwd = uniqueCwd("timestamp")
    const sentinelPath = hookCooldownPath(TEST_HOOK, cwd)
    const before = Date.now()
    await markHookCooldown(TEST_HOOK, cwd)
    const after = Date.now()
    const written = parseInt((await Bun.file(sentinelPath).text()).trim(), 10)
    expect(written).toBeGreaterThanOrEqual(before)
    expect(written).toBeLessThanOrEqual(after)
  })

  test("overwriting sentinel with a fresh timestamp brings hook back into cooldown", async () => {
    const cwd = uniqueCwd("overwrite")
    const sentinelPath = hookCooldownPath(TEST_HOOK, cwd)
    // Write old timestamp (outside cooldown)
    await Bun.write(sentinelPath, String(Date.now() - 2 * 60 * 1000))
    expect(await isWithinCooldown(TEST_HOOK, 60, cwd)).toBe(false)
    // Write fresh timestamp directly
    await Bun.write(sentinelPath, String(Date.now()))
    expect(await isWithinCooldown(TEST_HOOK, 60, cwd)).toBe(true)
  })
})

describe("session-scoped cooldown keys (issue #847)", () => {
  test("session id changes the sentinel path; omitting it keeps the repo-scoped path", () => {
    const cwd = uniqueCwd("scope")
    const repoScoped = hookCooldownPath(TEST_HOOK, cwd)
    const sessionA = hookCooldownPath(TEST_HOOK, cwd, "session-a")
    const sessionB = hookCooldownPath(TEST_HOOK, cwd, "session-b")
    expect(sessionA).not.toBe(repoScoped)
    expect(sessionB).not.toBe(repoScoped)
    expect(sessionA).not.toBe(sessionB)
    // Repo-scoped path is byte-identical to the pre-#847 golden value.
    expect(hookCooldownPath(TEST_HOOK, "/tmp/swiz-cooldown-golden")).toBe(
      `${TMP_ROOT}/swiz-hook-cooldown-cb5998f7.timestamp`
    )
  })

  test("session A's cooldown does not suppress session B", async () => {
    const cwd = uniqueCwd("peer-independent")
    await markHookCooldown(TEST_HOOK, cwd, "session-a")
    expect(await isWithinCooldown(TEST_HOOK, 60, cwd, "session-a")).toBe(true)
    expect(await isWithinCooldown(TEST_HOOK, 60, cwd, "session-b")).toBe(false)
    // Control: the same session re-triggering within the window stays suppressed.
    expect(await isWithinCooldown(TEST_HOOK, 60, cwd, "session-a")).toBe(true)
  })

  test("session-scoped marks do not arm the repo-scoped sentinel", async () => {
    const cwd = uniqueCwd("no-repo-bleed")
    await markHookCooldown(TEST_HOOK, cwd, "session-a")
    expect(await isWithinCooldown(TEST_HOOK, 60, cwd)).toBe(false)
  })
})

describe("extractCwd", () => {
  test("extracts cwd from a valid JSON payload", () => {
    const payload = JSON.stringify({ cwd: "/my/project", session_id: "abc" })
    expect(extractCwd(payload)).toBe("/my/project")
  })

  test("returns empty string when cwd key is absent", () => {
    const payload = JSON.stringify({ session_id: "abc" })
    expect(extractCwd(payload)).toBe("")
  })

  test("returns empty string for invalid JSON", () => {
    expect(extractCwd("not-json")).toBe("")
  })

  test("returns empty string for empty input", () => {
    expect(extractCwd("")).toBe("")
  })

  test("returns empty string when cwd is null", () => {
    const payload = JSON.stringify({ cwd: null })
    expect(extractCwd(payload)).toBe("")
  })
})

describe("missing-session cooldown diagnostics (#864)", () => {
  test.each([undefined, "", "   "])(
    "executes and logs once without reading or arming cooldown: %j",
    async (sessionId) => {
      const cwd = uniqueCwd(`missing-${crypto.randomUUID()}`)
      let executions = 0
      const entry: HookEntry = {
        matcher: undefined,
        hook: {
          hook: {
            name: TEST_HOOK,
            event: "stop",
            cooldownSeconds: 60,
            cooldownScope: "session",
            cooldownMode: "always",
            run: async () => {
              executions++
              return {}
            },
          },
        },
      }
      const logs = spyOn(debug, "debugLog").mockImplementation(() => {})
      const reads = spyOn(filters, "isWithinCooldown")
      const writes = spyOn(filters, "markHookCooldown")
      try {
        const result = await runEntry(
          entry,
          JSON.stringify({
            cwd,
            session_id: sessionId,
            tool_input: { command: "private-input" },
            _env: { TOKEN: "private-env" },
          }),
          cwd
        )
        expect(result.execution.status).toBe("no-output")
        expect(executions).toBe(1)
        expect(reads).not.toHaveBeenCalled()
        expect(writes).not.toHaveBeenCalled()
        expect(existsSync(hookCooldownPath(TEST_HOOK, cwd))).toBe(false)
        const diagnostics = logs.mock.calls
          .flat()
          .filter((line) => String(line).includes("cooldown-bypass"))
        expect(diagnostics).toEqual([
          `   cooldown-bypass ${JSON.stringify({ hook: TEST_HOOK, scope: "session", reason: "missing-session-id" })}`,
        ])
        expect(JSON.stringify(diagnostics)).not.toContain("private-")
        expect(JSON.stringify(diagnostics)).not.toContain(cwd)
      } finally {
        logs.mockRestore()
        reads.mockRestore()
        writes.mockRestore()
      }
    }
  )

  test.each(["session", "repo"] as const)(
    "retains %s cooldown checks without bypass diagnostics",
    async (scope) => {
      const cwd = uniqueCwd(`control-${crypto.randomUUID()}`)
      const sessionId = "valid-session"
      await markHookCooldown(TEST_HOOK, cwd, scope === "session" ? sessionId : undefined)
      const entry: HookEntry = {
        matcher: undefined,
        hook: {
          hook: {
            name: TEST_HOOK,
            event: "stop",
            cooldownSeconds: 60,
            cooldownScope: scope,
            run: async () => {
              throw new Error("Cooldown should suppress this hook")
            },
          },
        },
      }
      const logs = spyOn(debug, "debugLog").mockImplementation(() => {})
      try {
        const result = await runEntry(entry, JSON.stringify({ cwd, session_id: sessionId }), cwd)
        expect(result.execution.skipReason).toBe("cooldown-active")
        expect(
          logs.mock.calls.flat().some((line) => String(line).includes("cooldown-bypass"))
        ).toBe(false)
      } finally {
        logs.mockRestore()
      }
    }
  )
})
