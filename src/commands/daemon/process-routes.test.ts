import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"

let cachedProcesses: {
  providers: Record<string, number[]>
  pidCwds: Record<number, string>
  sessionPids?: Record<string, number[]>
} = { providers: { codex: [42] }, pidCwds: { 42: "/repo" } }
let matchedSessions: Array<{ id: string; provider?: string }> = [
  { id: "session", provider: "Codex" },
]
let deleteCalls = 0

void mock.module("./agent-process-discovery.ts", () => ({
  getActiveAgentProcesses: async () => cachedProcesses,
  getCachedAgentProcesses: async () => cachedProcesses,
}))

void mock.module("../../session-data-delete.ts", () => ({
  resolveSessionDeletionTargets: async () => ({
    matchedSessions,
    paths: [],
  }),
  deleteSessionData: async () => {
    deleteCalls++
    return { failedPaths: [], deletedCount: 1, sessionIds: ["session"] }
  },
}))

let routes: typeof import("./process-routes.ts")

beforeAll(async () => {
  routes = await import("./process-routes.ts")
})

beforeEach(() => {
  cachedProcesses = { providers: { codex: [42] }, pidCwds: { 42: "/repo" } }
  matchedSessions = [{ id: "session", provider: "Codex" }]
  deleteCalls = 0
})

function post(body: Record<string, unknown>): Request {
  return new Request("http://daemon/process", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

describe("process routes", () => {
  test("rejects unsafe or missing process identifiers", async () => {
    for (const pid of [undefined, 0, 1, -1, 1.5, "42"]) {
      const response = await routes.handleProcessKill(post({ pid, sessionId: "session" }))
      expect(response.status).toBe(400)
    }
  })

  test("rejects a kill that does not say which session it is for", async () => {
    for (const sessionId of [undefined, "", 42]) {
      const response = await routes.handleProcessKill(post({ pid: 42, sessionId }))
      expect(response.status).toBe(400)
    }
  })

  test("kills only the process running the named session", async () => {
    const mine = Bun.spawn(["sleep", "30"])
    const other = Bun.spawn(["sleep", "30"])
    try {
      cachedProcesses = {
        providers: { claude: [other.pid, mine.pid] },
        pidCwds: { [other.pid]: "/other", [mine.pid]: "/repo" },
        sessionPids: { theirs: [other.pid], session: [mine.pid] },
      }

      const refused = await routes.handleProcessKill(post({ pid: other.pid, sessionId: "session" }))
      expect(refused.status).toBe(409)
      expect(await refused.json()).toEqual({
        error: `Process ${other.pid} is not running session session. Nothing was stopped.`,
      })

      const killed = await routes.handleProcessKill(post({ pid: mine.pid, sessionId: "session" }))
      expect(killed.status).toBe(200)
      await mine.exited
      expect(mine.signalCode).toBe("SIGTERM")
      expect(other.exitCode).toBeNull()
      expect(other.signalCode).toBeNull()
    } finally {
      mine.kill()
      other.kill()
      await Promise.all([mine.exited, other.exited])
    }
  })

  test("refuses to kill a process it cannot match to a session", async () => {
    const child = Bun.spawn(["sleep", "30"])
    try {
      cachedProcesses = { providers: { codex: [child.pid] }, pidCwds: { [child.pid]: "/repo" } }
      const response = await routes.handleProcessKill(
        post({ pid: child.pid, sessionId: "session" })
      )
      expect(response.status).toBe(409)
      expect(child.exitCode).toBeNull()
      expect(child.signalCode).toBeNull()
    } finally {
      child.kill()
      await child.exited
    }
  })

  test("validates session deletion input", async () => {
    const response = await routes.handleSessionDelete(post({ cwd: "/repo" }))
    expect(response.status).toBe(400)
  })

  test("reports missing sessions", async () => {
    matchedSessions = []
    const response = await routes.handleSessionDelete(post({ cwd: "/repo", sessionId: "missing" }))

    expect(response.status).toBe(404)
    expect(deleteCalls).toBe(0)
  })

  test("blocks deletion while the matching provider is active", async () => {
    const response = await routes.handleSessionDelete(post({ cwd: "/repo", sessionId: "session" }))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: "Cannot delete session while provider process is active",
      providers: { codex: [42] },
    })
    expect(deleteCalls).toBe(0)
  })

  test("deletes sessions when no matching provider process is active", async () => {
    cachedProcesses = { providers: {}, pidCwds: {} }
    const response = await routes.handleSessionDelete(post({ cwd: "/repo", sessionId: "session" }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      deletedCount: 1,
      sessionIds: ["session"],
    })
    expect(deleteCalls).toBe(1)
  })

  test("returns the cached agent process snapshot", async () => {
    expect(await routes.handleProcessAgents().then((response) => response.json())).toEqual(
      cachedProcesses
    )
  })
})
