import { expect, mock, spyOn, test } from "bun:test"
import { join } from "node:path"
import { acquireEnvLock, releaseEnvLockFn, useTempDir } from "../utils/test-utils.ts"
import { claimTimeoutNotice, readClientTimeouts, recordClientTimeout } from "./client-timeouts.ts"
import { formatDaemonTimeout, resetDaemonBackoff, tryDaemonDispatch } from "./daemon-client.ts"
import * as dispatchLog from "./dispatch-log.ts"

const temp = useTempDir("swiz-timeout-client-")

async function withClient(fn: (port: number) => Promise<void>) {
  const home = await temp.create()
  await acquireEnvLock()
  const originalHome = process.env.HOME
  const original = process.env.SWIZ_NO_DAEMON
  try {
    process.env.HOME = home
    process.env.SWIZ_NO_DAEMON = ""
    const log = spyOn(dispatchLog, "appendDispatchLogLine").mockResolvedValue(undefined)
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      await fn(Number(process.env.SWIZ_DAEMON_PORT) || 7943)
    } finally {
      stderr.mockRestore()
      log.mockRestore()
    }
  } finally {
    resetDaemonBackoff()
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    if (original === undefined) delete process.env.SWIZ_NO_DAEMON
    else process.env.SWIZ_NO_DAEMON = original
    releaseEnvLockFn()
  }
}

test("an output-free Cursor event leaves the next prompt notice available", async () => {
  await withClient(async () => {
    const recover = (canonicalEvent: string, hookEventName: string) =>
      formatDaemonTimeout(
        { kind: "timeout" },
        { canonicalEvent, hookEventName },
        { _agent: "cursor" },
        null
      )
    expect(await recover("notification", "afterAgentResponse")).toEqual({})
    expect(await recover("userPromptSubmit", "beforeSubmitPrompt")).toEqual({
      user_message: expect.stringContaining("Swiz skipped context hooks"),
    })
    expect(await recover("userPromptSubmit", "beforeSubmitPrompt")).toEqual({})
  })
})

test("a breaker skip can warn about missing context without fabricating a timeout", async () => {
  await withClient(async (port) => {
    const cwd = process.env.HOME!
    const circuitPath = join(cwd, "circuit")
    const send = mock(async () => new Response(null, { status: 504 }))
    const dispatch = async (canonicalEvent: string, hookEventName: string) => {
      resetDaemonBackoff()
      const event = { canonicalEvent, hookEventName }
      const result = await tryDaemonDispatch(canonicalEvent, hookEventName, "{}", {
        cwd,
        circuitPath,
        fetch: send,
      })
      if (result.kind !== "timeout") throw new Error("Expected simulated timeout")
      return formatDaemonTimeout(result, event, { _agent: "claude" }, null)
    }
    expect(await readClientTimeouts(port)).toEqual({})
    expect(await dispatch("preToolUse", "PreToolUse")).toEqual({})
    expect(await dispatch("preToolUse", "PreToolUse")).toEqual({})
    expect(await dispatch("userPromptSubmit", "UserPromptSubmit")).toEqual({
      systemMessage: expect.stringContaining("daemon recovers"),
    })
    expect(await dispatch("postCompact", "PostCompact")).toEqual({})
    expect(send).toHaveBeenCalledTimes(2)
    expect(dispatchLog.appendDispatchLogLine).toHaveBeenCalledTimes(2)
    expect(await readClientTimeouts(port)).toEqual({ preToolUse: 2 })
  })
})

test("suppression lasts five minutes across events and never suppresses counts", async () => {
  await withClient(async (port) => {
    const started = Date.now()
    const clock = spyOn(Date, "now").mockReturnValue(started)
    const report = async (event: string) => {
      await recordClientTimeout(port, event, "/repo", 8000)
      return claimTimeoutNotice(port)
    }
    try {
      expect(await report("sessionStart")).toBe(true)
      clock.mockReturnValue(started + 299_999)
      expect(await report("userPromptSubmit")).toBe(false)
      clock.mockReturnValue(started + 300_000)
      expect(await report("sessionStart")).toBe(true)
      expect(dispatchLog.appendDispatchLogLine).toHaveBeenCalledTimes(3)
      expect(await readClientTimeouts(port)).toEqual({ sessionStart: 2, userPromptSubmit: 1 })
    } finally {
      clock.mockRestore()
    }
  })
})

test("a broken counter cache cannot prevent logging or change recovery decisions", async () => {
  await withClient(async (port) => {
    const home = process.env.HOME!
    await Bun.write(join(home, ".cache", "swiz", "dispatch-timeouts.db"), "invalid database")
    await recordClientTimeout(port, "postCompact", home, 8000)
    expect(dispatchLog.appendDispatchLogLine).toHaveBeenCalledTimes(1)
    expect(await claimTimeoutNotice(port)).toBe(false)
    expect(await readClientTimeouts(port)).toBeNull()
  })
})
