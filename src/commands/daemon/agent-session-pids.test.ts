import { describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { useTempDir } from "../../utils/test-utils.ts"
import {
  parseProcessStartTimes,
  readClaudeSessionPids,
  sessionProcessPids,
} from "./agent-session-pids.ts"

const homes = useTempDir("swiz-session-pids-")
const STARTED = "Wed Dec 30 17:35:35 2026"

async function homeWithRecords(records: Record<string, unknown>): Promise<string> {
  const home = await homes.create()
  const directory = join(home, ".claude", "sessions")
  await mkdir(directory, { recursive: true })
  for (const [name, record] of Object.entries(records)) {
    const content = typeof record === "string" ? record : JSON.stringify(record)
    await Bun.write(join(directory, `${name}.json`), content)
  }
  return home
}

function startedAt(startTime: string) {
  return async (pids: number[]) => new Map(pids.map((pid) => [pid, startTime]))
}

describe("parseProcessStartTimes", () => {
  test("reads each process and evens out the padding ps adds", () => {
    const stdout = "43444 Wed Dec 30 17:35:35 2026    \n  501 Fri Jan  1 09:00:00 2027\n\n"
    expect([...parseProcessStartTimes(stdout)]).toEqual([
      [43444, STARTED],
      [501, "Fri Jan 1 09:00:00 2027"],
    ])
  })
})

describe("readClaudeSessionPids", () => {
  test("links each process to the session it is on", async () => {
    const home = await homeWithRecords({
      100: { pid: 100, sessionId: "first", procStart: STARTED },
      200: { pid: 200, sessionId: "second", procStart: STARTED },
      300: { pid: 300, sessionId: "second", procStart: STARTED },
    })
    expect(
      await readClaudeSessionPids([100, 200, 300], { home, readStartTimes: startedAt(STARTED) })
    ).toEqual({ first: [100], second: [200, 300] })
  })

  test("ignores a record left behind by an earlier process with the same ID", async () => {
    const home = await homeWithRecords({
      100: { pid: 100, sessionId: "finished", procStart: "Mon Dec 28 11:14:19 2026" },
      200: { pid: 200, sessionId: "running", procStart: STARTED },
    })
    expect(
      await readClaudeSessionPids([100, 200], { home, readStartTimes: startedAt(STARTED) })
    ).toEqual({ running: [200] })
  })

  test("leaves out anything it cannot confirm", async () => {
    const home = await homeWithRecords({
      100: "not json",
      200: { pid: 200, sessionId: "no-start-time" },
      300: { pid: 999, sessionId: "wrong-process", procStart: STARTED },
      500: { pid: 500, sessionId: "confirmed", procStart: STARTED },
    })
    expect(
      await readClaudeSessionPids([100, 200, 300, 400, 500], {
        home,
        readStartTimes: startedAt(STARTED),
      })
    ).toEqual({ confirmed: [500] })
  })

  test("leaves out every process when start times cannot be read", async () => {
    const home = await homeWithRecords({
      100: { pid: 100, sessionId: "first", procStart: STARTED },
    })
    const readStartTimes = async () => {
      throw new Error("ps unavailable")
    }
    expect(await readClaudeSessionPids([100], { home, readStartTimes })).toEqual({})
  })

  test("matches the start time the system reports for a real process", async () => {
    const child = Bun.spawn(["sleep", "30"])
    try {
      const ps = Bun.spawn(["ps", "-o", "lstart=", "-p", String(child.pid)], {
        env: { ...process.env, LC_ALL: "C" },
      })
      const procStart = (await new Response(ps.stdout).text()).trim()
      await ps.exited
      const home = await homeWithRecords({
        [child.pid]: { pid: child.pid, sessionId: "real", procStart },
      })
      expect(await readClaudeSessionPids([child.pid], { home })).toEqual({ real: [child.pid] })
    } finally {
      child.kill()
      await child.exited
    }
  })
})

describe("sessionProcessPids", () => {
  test("returns nothing for unknown sessions, including names every object has", () => {
    const snapshot = { sessionPids: { known: [100] } }
    expect(sessionProcessPids(snapshot, "known")).toEqual([100])
    expect(sessionProcessPids(snapshot, "other")).toEqual([])
    expect(sessionProcessPids(snapshot, "constructor")).toEqual([])
    expect(sessionProcessPids({}, "known")).toEqual([])
  })
})
