import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sessionStoreKey } from "../tasks/task-repository.ts"
import { taskStoreId } from "../tasks/task-store-path.ts"
import { projectKeyFromCwd } from "../transcript-utils.ts"
import { acquireEnvLock, releaseEnvLockFn, runCommandInProcess } from "../utils/test-utils.ts"
import {
  compareTaskIds,
  findTaskAcrossSessions,
  getSessionIdsByCwdScan,
  getSessionIdsForProject,
  getSessions,
  legacySessionPrefix,
  parseTaskId,
  resolveTaskById,
  runTasks,
  sessionPrefix,
  tasksCommand,
  verifyTaskSubject,
} from "./tasks.ts"

const TMP = join(tmpdir(), `swiz-tasks-test-${process.pid}-${Date.now()}`)
const TASKS = join(TMP, "tasks")
const PROJECTS = join(TMP, "projects")
const FILTER_CWD = "/Users/test/Development/myproject"

// Serialize tests that modify process.env.HOME or process.chdir
let _queue: Promise<unknown> = Promise.resolve()
async function serial<T>(fn: () => Promise<T>): Promise<T> {
  const result = _queue.then(fn)
  _queue = result.catch(() => {})
  return result
}

async function serialEnv<T>(fn: () => Promise<T>): Promise<T> {
  return serial(async () => {
    await acquireEnvLock()
    try {
      return await fn()
    } finally {
      releaseEnvLockFn()
    }
  })
}

async function runTasksCli(
  envOverrides: Record<string, string | undefined>,
  setup?: (cwd: string) => Promise<void>
) {
  const cwd = join(TMP, `tasks-cli-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  await mkdir(cwd, { recursive: true })
  await setup?.(cwd)

  return runCommandInProcess(tasksCommand, [], {
    cwd,
    env: { AI_TEST_NO_BACKEND: "1", ...envOverrides },
  })
}

// Session IDs
const SESSION_A = "aaaa-aaaa-aaaa"
const SESSION_B = "bbbb-bbbb-bbbb"
const SESSION_C = "cccc-cccc-cccc"

// Clear environment variables that trigger agent detection so native tests use mocked HOME
const _savedClaudeCode = process.env.CLAUDECODE
const _savedGeminiCli = process.env.GEMINI_CLI
const _savedGeminiProjectDir = process.env.GEMINI_PROJECT_DIR
const _savedCodexManaged = process.env.CODEX_MANAGED_BY_NPM
const _savedCodexThread = process.env.CODEX_THREAD_ID

delete process.env.CLAUDECODE
delete process.env.GEMINI_CLI
delete process.env.GEMINI_PROJECT_DIR
delete process.env.CODEX_MANAGED_BY_NPM
delete process.env.CODEX_THREAD_ID

afterAll(() => {
  if (_savedClaudeCode) process.env.CLAUDECODE = _savedClaudeCode
  if (_savedGeminiCli) process.env.GEMINI_CLI = _savedGeminiCli
  if (_savedGeminiProjectDir) process.env.GEMINI_PROJECT_DIR = _savedGeminiProjectDir
  if (_savedCodexManaged) process.env.CODEX_MANAGED_BY_NPM = _savedCodexManaged
  if (_savedCodexThread) process.env.CODEX_THREAD_ID = _savedCodexThread
})

beforeAll(async () => {
  // ── Task directories (3 sessions) ──
  await mkdir(join(TASKS, SESSION_A), { recursive: true })
  await mkdir(join(TASKS, SESSION_B), { recursive: true })
  await mkdir(join(TASKS, SESSION_C), { recursive: true })
  // Write a dummy task file so stat works
  for (const s of [SESSION_A, SESSION_B, SESSION_C]) {
    await writeFile(
      join(TASKS, s, "1.json"),
      JSON.stringify({
        id: "1",
        subject: "Test task",
        description: "desc",
        status: "completed",
        blocks: [],
        blockedBy: [],
      })
    )
  }
  // Write a task #120 only in SESSION_B (simulates compaction-orphaned task)
  await writeFile(
    join(TASKS, SESSION_B, "120.json"),
    JSON.stringify({
      id: "120",
      subject: "Push and verify CI",
      description: "Verify CI after push",
      status: "in_progress",
      blocks: [],
      blockedBy: [],
    })
  )
  // Write task #200 in SESSION_B and SESSION_C (simulates cross-session ID collision)
  for (const s of [SESSION_B, SESSION_C]) {
    await writeFile(
      join(TASKS, s, "200.json"),
      JSON.stringify({
        id: "200",
        subject: s === SESSION_B ? "Deploy staging" : "Deploy production",
        description: "Colliding task ID across sessions",
        status: s === SESSION_B ? "in_progress" : "completed",
        blocks: [],
        blockedBy: [],
      })
    )
  }

  // Write a prefixed task in SESSION_C (simulates session-scoped ID)
  const prefixC = SESSION_C.replace(/-/g, "").slice(0, 4).toLowerCase()
  await writeFile(
    join(TASKS, SESSION_C, `${prefixC}-10.json`),
    JSON.stringify({
      id: `${prefixC}-10`,
      subject: "Prefixed task in session C",
      description: "Session-scoped task ID",
      status: "pending",
      blocks: [],
      blockedBy: [],
    })
  )

  // ── Project directory matching the canonical key ──
  // This directory holds transcripts for SESSION_A only (fast-path match).
  const canonicalKey = projectKeyFromCwd(FILTER_CWD)
  const canonicalDir = join(PROJECTS, canonicalKey)
  await mkdir(canonicalDir, { recursive: true })
  await writeFile(
    join(canonicalDir, `${SESSION_A}.jsonl`),
    `${JSON.stringify({ type: "user", cwd: FILTER_CWD })}\n`
  )

  // ── Alternate project directory (different encoding) ──
  // Simulates an older encoding that doesn't match projectKeyFromCwd().
  // Holds transcripts for SESSION_B and SESSION_C.
  const altDir = join(PROJECTS, "alt-legacy-encoding")
  await mkdir(altDir, { recursive: true })
  await writeFile(
    join(altDir, `${SESSION_B}.jsonl`),
    `${JSON.stringify({ type: "user", cwd: FILTER_CWD })}\n`
  )
  await writeFile(
    join(altDir, `${SESSION_C}.jsonl`),
    `${JSON.stringify({ type: "user", cwd: FILTER_CWD })}\n`
  )
})

afterAll(async () => {
  // Restore CLAUDECODE after all tests
  if (_savedClaudeCode === undefined) delete process.env.CLAUDECODE
  else process.env.CLAUDECODE = _savedClaudeCode

  const { rm } = await import("node:fs/promises")
  await rm(TMP, { recursive: true, force: true })
})

// ─── getSessionIdsForProject ─────────────────────────────────────────────────

describe("getSessionIdsForProject", () => {
  it("returns session IDs from the canonical project directory", async () => {
    const key = projectKeyFromCwd(FILTER_CWD)
    const ids = await getSessionIdsForProject(key, PROJECTS)
    expect(ids.has(SESSION_A)).toBe(true)
    expect(ids.size).toBe(1)
  })

  it("returns empty set for nonexistent project key", async () => {
    const ids = await getSessionIdsForProject("nonexistent-key", PROJECTS)
    expect(ids.size).toBe(0)
  })
})

// ─── getSessionIdsByCwdScan ──────────────────────────────────────────────────

describe("getSessionIdsByCwdScan", () => {
  it("finds sessions by scanning transcript cwd values", async () => {
    const ids = await getSessionIdsByCwdScan(FILTER_CWD, [SESSION_B, SESSION_C], PROJECTS)
    expect(ids.has(SESSION_B)).toBe(true)
    expect(ids.has(SESSION_C)).toBe(true)
    expect(ids.size).toBe(2)
  })

  it("skips candidates not in the candidate list", async () => {
    // SESSION_A exists in canonical dir but is not a candidate
    const ids = await getSessionIdsByCwdScan(FILTER_CWD, [SESSION_B], PROJECTS)
    expect(ids.has(SESSION_B)).toBe(true)
    expect(ids.has(SESSION_A)).toBe(false)
    expect(ids.size).toBe(1)
  })

  it("returns empty set when cwd does not match", async () => {
    const ids = await getSessionIdsByCwdScan("/no/match", [SESSION_A, SESSION_B], PROJECTS)
    expect(ids.size).toBe(0)
  })
})

// ─── getSessions ─────────────────────────────────────────────────────────────

describe("getSessions", () => {
  it("returns all sessions when no filterCwd", async () => {
    const sessions = await getSessions(undefined, TASKS, PROJECTS)
    expect(sessions.sort()).toEqual([SESSION_A, SESSION_B, SESSION_C].sort())
  })

  it("returns only fast-path session when all are under canonical key", async () => {
    // Create a projects dir with only the canonical key containing SESSION_A
    const isolatedProjects = join(TMP, "projects-isolated")
    const key = projectKeyFromCwd(FILTER_CWD)
    await mkdir(join(isolatedProjects, key), { recursive: true })
    await writeFile(
      join(isolatedProjects, key, `${SESSION_A}.jsonl`),
      `${JSON.stringify({ type: "user", cwd: FILTER_CWD })}\n`
    )

    const sessions = await getSessions(FILTER_CWD, TASKS, isolatedProjects)
    expect(sessions).toContain(SESSION_A)
  })

  it("merges fast-path AND fallback sessions (partial match)", async () => {
    // The key test: SESSION_A is under the canonical key (fast path),
    // SESSION_B and SESSION_C are under alt-legacy-encoding (fallback).
    // All three must be returned.
    const sessions = await getSessions(FILTER_CWD, TASKS, PROJECTS)
    expect(sessions).toContain(SESSION_A)
    expect(sessions).toContain(SESSION_B)
    expect(sessions).toContain(SESSION_C)
    expect(sessions.length).toBe(3)
  })

  it("returns empty array when filterCwd matches no sessions", async () => {
    const sessions = await getSessions("/nonexistent/path", TASKS, PROJECTS)
    expect(sessions).toEqual([])
  })

  it("returns all sessions when filterCwd matches no sessions (compaction fallback scenario)", async () => {
    // Simulates post-compaction: task dir exists but transcript hasn't been indexed yet.
    // getSessions("/nonexistent/path") returns [] — callers fall back to getSessions(undefined).
    const noMatch = await getSessions("/nonexistent/path", TASKS, PROJECTS)
    expect(noMatch).toEqual([])
    // The fallback call (undefined filterCwd) still finds all sessions:
    const allSessions = await getSessions(undefined, TASKS, PROJECTS)
    expect(allSessions).toContain(SESSION_A)
    expect(allSessions).toContain(SESSION_B)
    expect(allSessions).toContain(SESSION_C)
    expect(allSessions.length).toBe(3)
  })
})

// ─── verifyTaskSubject ────────────────────────────────────────────────────────

describe("verifyTaskSubject", () => {
  it("passes when verify text is a prefix of the subject", () => {
    expect(verifyTaskSubject("Push and verify CI", "Push and")).toBeNull()
    expect(verifyTaskSubject("Implement feature X", "implement")).toBeNull()
  })

  it("is case-insensitive", () => {
    expect(verifyTaskSubject("Push and verify CI", "PUSH AND")).toBeNull()
    expect(verifyTaskSubject("IMPLEMENT FEATURE", "implement")).toBeNull()
  })

  it("fails when verify text does not match the subject prefix", () => {
    const error = verifyTaskSubject("Push and verify CI", "Fix bug")
    expect(error).not.toBeNull()
    expect(error).toContain("Verification failed")
    expect(error).toContain("Push and verify CI")
  })

  it("matches the full subject exactly", () => {
    expect(verifyTaskSubject("Fix bug", "Fix bug")).toBeNull()
  })
})

// ─── findTaskAcrossSessions ──────────────────────────────────────────────────

describe("findTaskAcrossSessions", () => {
  it("finds a task in a non-primary session", async () => {
    // Task #120 exists only in SESSION_B
    const results = await findTaskAcrossSessions("120", undefined, TASKS, PROJECTS)
    expect(results.length).toBe(1)
    expect(results[0]!.storeKey).toEqual(sessionStoreKey(SESSION_B))
    expect(results[0]!.task.id).toBe("120")
    expect(results[0]!.task.subject).toBe("Push and verify CI")
  })

  it("returns all matches when task ID exists in multiple sessions", async () => {
    // Task #1 exists in all three sessions
    const results = await findTaskAcrossSessions("1", undefined, TASKS, PROJECTS)
    expect(results.length).toBe(3)
    const sessionIds = results.map((r) => taskStoreId(r.storeKey)).sort()
    expect(sessionIds).toEqual([SESSION_A, SESSION_B, SESSION_C].sort())
  })

  it("returns empty array for a nonexistent task ID", async () => {
    const results = await findTaskAcrossSessions("999", undefined, TASKS, PROJECTS)
    expect(results.length).toBe(0)
  })

  it("scopes search to project sessions when filterCwd is provided", async () => {
    // Create an isolated setup where only SESSION_A matches the CWD.
    // SESSION_B and SESSION_C are indexed under a different project key to
    // simulate the real-world case where they belong to other projects —
    // this prevents the compaction-gap fallback from including them.
    const isolatedProjects = join(TMP, "projects-isolated-cross")
    const key = projectKeyFromCwd(FILTER_CWD)
    await mkdir(join(isolatedProjects, key), { recursive: true })
    await writeFile(
      join(isolatedProjects, key, `${SESSION_A}.jsonl`),
      `${JSON.stringify({ type: "user", cwd: FILTER_CWD })}\n`
    )
    const otherKey = "other-project-cross"
    await mkdir(join(isolatedProjects, otherKey), { recursive: true })
    await writeFile(join(isolatedProjects, otherKey, `${SESSION_B}.jsonl`), "\n")
    await writeFile(join(isolatedProjects, otherKey, `${SESSION_C}.jsonl`), "\n")

    // Task #120 is in SESSION_B which is NOT in this project — must not match
    const results = await findTaskAcrossSessions("120", FILTER_CWD, TASKS, isolatedProjects)
    expect(results.length).toBe(0)
  })
})

// ─── resolveTaskById ─────────────────────────────────────────────────────────

describe("resolveTaskById", () => {
  it("resolves from primary session when task exists there", async () => {
    // Task #1 exists in SESSION_A
    const result = await resolveTaskById("1", SESSION_A, undefined, TASKS, PROJECTS)
    expect(result.storeKey).toEqual(sessionStoreKey(SESSION_A))
    expect(result.task.id).toBe("1")
  })

  it("falls back to another session when task is not in primary", async () => {
    // Task #120 only exists in SESSION_B — pass SESSION_A as primary
    const result = await resolveTaskById("120", SESSION_A, undefined, TASKS, PROJECTS)
    expect(result.storeKey).toEqual(sessionStoreKey(SESSION_B))
    expect(result.task.id).toBe("120")
    expect(result.task.subject).toBe("Push and verify CI")
  })

  it("throws for nonexistent task ID", async () => {
    await expect(resolveTaskById("999", SESSION_A, undefined, TASKS, PROJECTS)).rejects.toThrow(
      "Task #999 not found in any session for this project."
    )
  })

  it("includes recent task IDs in not-found error message", async () => {
    let errorMessage = ""
    try {
      await resolveTaskById("999", SESSION_A, undefined, TASKS, PROJECTS)
    } catch (e) {
      errorMessage = (e as Error).message
    }
    expect(errorMessage).toContain("Recent tasks in this session:")
    // Should list tasks from SESSION_A with their IDs and subjects
    expect(errorMessage).toMatch(/#\d+ \[(pending|in_progress|completed|cancelled)\]:/)
  })

  it("prefers primary session over fallback for same task ID", async () => {
    // Task #1 exists in all sessions — primary should win
    const result = await resolveTaskById("1", SESSION_C, undefined, TASKS, PROJECTS)
    expect(result.storeKey).toEqual(sessionStoreKey(SESSION_C))
  })

  it("throws disambiguation error when task ID collides across sessions", async () => {
    // Task #200 exists in SESSION_B and SESSION_C but not SESSION_A
    await expect(resolveTaskById("200", SESSION_A, undefined, TASKS, PROJECTS)).rejects.toThrow(
      /Task #200 exists in 2 sessions/
    )
  })

  it("disambiguation error includes session details", async () => {
    try {
      await resolveTaskById("200", SESSION_A, undefined, TASKS, PROJECTS)
      expect.unreachable("should have thrown")
    } catch (err: unknown) {
      const msg = (err as Error).message
      expect(msg).toContain("--session")
      expect(msg).toContain("Deploy staging")
      expect(msg).toContain("Deploy production")
    }
  })

  it("resolves prefixed task ID directly via session prefix", async () => {
    const prefixC = sessionPrefix(SESSION_C)
    const result = await resolveTaskById(`${prefixC}-10`, SESSION_A, undefined, TASKS, PROJECTS)
    expect(result.storeKey).toEqual(sessionStoreKey(SESSION_C))
    expect(result.task.subject).toBe("Prefixed task in session C")
  })

  it("throws for prefixed ID with no matching session", async () => {
    await expect(resolveTaskById("zzzz-99", SESSION_A, undefined, TASKS, PROJECTS)).rejects.toThrow(
      /no session with prefix "zzzz" exists in this project/
    )
  })

  it("includes recent session IDs in no-session error for agent recovery", async () => {
    // The error should inline session IDs so the agent can recover without running swiz tasks.
    try {
      await resolveTaskById("zzzz-99", SESSION_A, undefined, TASKS, PROJECTS)
      expect.unreachable("should have thrown")
    } catch (err: unknown) {
      const msg = (err as Error).message
      // At least one known session prefix should appear inline
      const knownPrefix = SESSION_A.slice(0, 8)
      expect(msg).toContain(knownPrefix)
    }
  })

  it("throws distinct error when session matches prefix but task file is absent", async () => {
    // SESSION_C exists and has prefix cccc, but task cccc-99 was never written.
    const prefixC = sessionPrefix(SESSION_C)
    try {
      await resolveTaskById(`${prefixC}-99`, SESSION_A, undefined, TASKS, PROJECTS)
      expect.unreachable("should have thrown")
    } catch (err: unknown) {
      const msg = (err as Error).message
      // Must name the matched session (not claim no session exists)
      expect(msg).toContain(SESSION_C.slice(0, 8))
      // Must give actionable guidance
      expect(msg).toContain("--session")
      // Must NOT say "matched no session" (the old misleading message)
      expect(msg).not.toContain("matched no session")
    }
  })

  it("hint on session-found-but-task-absent uses matching session tasks, not primary", async () => {
    // Verify buildRecentTasksHint is called with matchingSession, not primarySessionId.
    // SESSION_C has task cccc-10 but not cccc-99. The hint should reference cccc-10.
    const prefixC = sessionPrefix(SESSION_C)
    try {
      await resolveTaskById(`${prefixC}-99`, SESSION_A, undefined, TASKS, PROJECTS)
      expect.unreachable("should have thrown")
    } catch (err: unknown) {
      const msg = (err as Error).message
      // The hint should list tasks from SESSION_C (which has cccc-10)
      expect(msg).toContain("Prefixed task in session C")
    }
  })

  // ── filterCwd scope-parity tests (regression for #193) ──────────────────────
  // Before the fix, the prefixed ID path called getSessions(undefined,...) and
  // ignored filterCwd, letting it resolve tasks outside the current project.
  // After the fix both paths honour the same filterCwd scope.

  it("prefixed ID respects filterCwd — rejects task outside scoped sessions", async () => {
    // Isolated projects dir: only SESSION_A is mapped to FILTER_CWD.
    // SESSION_B and SESSION_C are indexed under a different project key to
    // simulate the real-world case where they belong to other projects —
    // this prevents the compaction-gap fallback from including them.
    const scopedProjects = join(TMP, "projects-scope-parity")
    const key = projectKeyFromCwd(FILTER_CWD)
    await mkdir(join(scopedProjects, key), { recursive: true })
    await writeFile(
      join(scopedProjects, key, `${SESSION_A}.jsonl`),
      `${JSON.stringify({ type: "user", cwd: FILTER_CWD })}\n`
    )
    const otherKey1 = "other-project-scope-parity"
    await mkdir(join(scopedProjects, otherKey1), { recursive: true })
    await writeFile(join(scopedProjects, otherKey1, `${SESSION_B}.jsonl`), "\n")
    await writeFile(join(scopedProjects, otherKey1, `${SESSION_C}.jsonl`), "\n")

    const prefixC = sessionPrefix(SESSION_C)
    // SESSION_C is outside the scoped project — should throw
    await expect(
      resolveTaskById(`${prefixC}-10`, SESSION_A, FILTER_CWD, TASKS, scopedProjects)
    ).rejects.toThrow()
  })

  it("unprefixed ID also respects filterCwd — rejects task outside scoped sessions", async () => {
    // Mirror test for unprefixed path: task #120 lives in SESSION_B which is NOT
    // in scopedProjects2 (only SESSION_A is). Must throw, not return SESSION_B's task.
    // SESSION_B and SESSION_C are indexed under a different project key to
    // simulate the real-world case where they belong to other projects.
    const scopedProjects2 = join(TMP, "projects-scope-parity-2")
    const key = projectKeyFromCwd(FILTER_CWD)
    await mkdir(join(scopedProjects2, key), { recursive: true })
    await writeFile(
      join(scopedProjects2, key, `${SESSION_A}.jsonl`),
      `${JSON.stringify({ type: "user", cwd: FILTER_CWD })}\n`
    )
    const otherKey2 = "other-project-scope-parity-2"
    await mkdir(join(scopedProjects2, otherKey2), { recursive: true })
    await writeFile(join(scopedProjects2, otherKey2, `${SESSION_B}.jsonl`), "\n")
    await writeFile(join(scopedProjects2, otherKey2, `${SESSION_C}.jsonl`), "\n")

    // Task #120 only exists in SESSION_B — which is excluded by filterCwd
    await expect(
      resolveTaskById("120", SESSION_A, FILTER_CWD, TASKS, scopedProjects2)
    ).rejects.toThrow()
  })

  it("both ID forms agree on scope — same project, same result", async () => {
    // When both SESSION_A and SESSION_C are in scope, the prefixed path and the
    // unprefixed path should both find their respective tasks.
    // Reuse the shared PROJECTS dir (SESSION_A via canonicalKey, SESSION_C via altDir).

    // Unprefixed: task #1 in SESSION_A resolves correctly under FILTER_CWD
    const unprefixedResult = await resolveTaskById("1", SESSION_A, FILTER_CWD, TASKS, PROJECTS)
    expect(unprefixedResult.storeKey).toEqual(sessionStoreKey(SESSION_A))
    expect(unprefixedResult.task.id).toBe("1")

    // Prefixed: cccc-10 in SESSION_C resolves correctly under FILTER_CWD (SESSION_C is in scope)
    const prefixC = sessionPrefix(SESSION_C)
    const prefixedResult = await resolveTaskById(
      `${prefixC}-10`,
      SESSION_A,
      FILTER_CWD,
      TASKS,
      PROJECTS
    )
    expect(prefixedResult.storeKey).toEqual(sessionStoreKey(SESSION_C))
    expect(prefixedResult.task.subject).toBe("Prefixed task in session C")
  })
})

// ─── sessionPrefix ──────────────────────────────────────────────────────────

describe("sessionPrefix", () => {
  it("extracts first 4 hex chars from UUID", () => {
    expect(sessionPrefix("aaaa-aaaa-aaaa")).toBe("aaaa")
    expect(sessionPrefix("AbCd-1234-5678")).toBe("abcd")
    expect(sessionPrefix("7ed7644d-3b7c-4d02-8278-9aa2d4059950")).toBe("7ed7")
    expect(sessionPrefix("1b1b475a-0000-4000-8000-000000000000")).toBe("1b1b")
  })

  it("handles short session IDs", () => {
    expect(sessionPrefix("ab")).toBe("ab")
    expect(sessionPrefix("")).toBe("")
  })

  it("hashes short dashed keys so their task ids stay parseable", () => {
    // projectKeyFromCwd("/") is "-": a verbatim prefix made every id "--1".
    for (const key of ["-", "-a", "a-b"]) {
      const prefix = sessionPrefix(key)
      expect(prefix).toMatch(/^[0-9a-f]{4}$/)
      expect(parseTaskId(`${prefix}-7`)).toEqual({ prefix, seq: 7 })
    }
  })

  it("derives distinct sha256 4-hex prefixes for path-derived project keys", () => {
    const swiz = sessionPrefix("-Users-matthewherod-Development-swiz")
    const plugg = sessionPrefix("-Users-matthewherod-Development-plugg-platform")
    const resect = sessionPrefix("-Users-matthewherod-Development-resect")
    const linux = sessionPrefix("-home-alice-code-api")

    expect(swiz).toMatch(/^[0-9a-f]{4}$/)
    expect(plugg).toMatch(/^[0-9a-f]{4}$/)
    expect(resect).toMatch(/^[0-9a-f]{4}$/)
    expect(linux).toMatch(/^[0-9a-f]{4}$/)

    expect(swiz).not.toBe(plugg)
    expect(plugg).not.toBe(resect)
    expect(swiz).not.toBe(resect)
  })

  it("legacySessionPrefix extracts 4-char head without dashes", () => {
    expect(legacySessionPrefix("-Users-matthewherod-Development-swiz")).toBe("user")
    expect(legacySessionPrefix("-home-alice-code-api")).toBe("home")
    expect(legacySessionPrefix("aaaa-aaaa-aaaa")).toBe("aaaa")
  })
})

// ─── parseTaskId ────────────────────────────────────────────────────────────

describe("parseTaskId", () => {
  it("parses plain numeric IDs", () => {
    const { prefix, seq } = parseTaskId("42")
    expect(prefix).toBeNull()
    expect(seq).toBe(42)
  })

  it("parses prefixed IDs", () => {
    const { prefix, seq } = parseTaskId("a3f2-5")
    expect(prefix).toBe("a3f2")
    expect(seq).toBe(5)
  })

  it("handles multi-digit sequences", () => {
    const { prefix, seq } = parseTaskId("b7c1-123")
    expect(prefix).toBe("b7c1")
    expect(seq).toBe(123)
  })
})

// ─── compareTaskIds ─────────────────────────────────────────────────────────

describe("compareTaskIds", () => {
  it("sorts numeric IDs numerically", () => {
    const ids = ["3", "1", "10", "2"]
    expect(ids.sort(compareTaskIds)).toEqual(["1", "2", "3", "10"])
  })

  it("places numeric IDs before prefixed IDs", () => {
    const ids = ["a3f2-1", "1", "b7c1-2"]
    expect(ids.sort(compareTaskIds)).toEqual(["1", "a3f2-1", "b7c1-2"])
  })

  it("sorts prefixed IDs by prefix then sequence", () => {
    const ids = ["b7c1-2", "a3f2-3", "a3f2-1", "b7c1-1"]
    expect(ids.sort(compareTaskIds)).toEqual(["a3f2-1", "a3f2-3", "b7c1-1", "b7c1-2"])
  })
})

// ─── complete --dry-run validation ──────────────────────────────────────────
// The dry-run path calls resolveTaskById for the given ID and reports
// whether the task exists — without writing or mutating anything.

describe("complete --dry-run: resolveTaskById validation", () => {
  it("resolves a task that exists in the session", async () => {
    // Task #1 exists in SESSION_A — resolution should succeed
    const result = await resolveTaskById("1", SESSION_A, FILTER_CWD, TASKS, PROJECTS)
    expect(result.task.id).toBe("1")
    expect(result.task.subject).toBe("Test task")
  })

  it("throws 'not found' for a task ID that does not exist", async () => {
    await expect(resolveTaskById("9999", SESSION_A, FILTER_CWD, TASKS, PROJECTS)).rejects.toThrow(
      /not found/
    )
  })

  it("throws for a missing task even when session is valid", async () => {
    // SESSION_B has task 120 but not task 999
    await expect(resolveTaskById("999", SESSION_B, FILTER_CWD, TASKS, PROJECTS)).rejects.toThrow(
      /not found/
    )
  })

  it("does not write any files during dry-run validation", async () => {
    // Resolution of an existing task is pure read — no side effects
    const { readdir } = await import("node:fs/promises")
    const before = await readdir(join(TASKS, SESSION_A))
    await resolveTaskById("1", SESSION_A, FILTER_CWD, TASKS, PROJECTS)
    const after = await readdir(join(TASKS, SESSION_A))
    expect(after).toEqual(before)
  })
})

// ─── Issue #242 regressions ───────────────────────────────────────────────────

describe("tasks command regressions (#242)", () => {
  it("status updates without --state when explicit session is provided", async () => {
    await serialEnv(async () => {
      const home = join(TMP, "issue-242-home-status")
      const repoCwd = join(TMP, "issue-242-repo-status")
      const sessionId = "11111111-aaaa-bbbb-cccc-000000000001"
      const taskId = "1"
      const taskPath = join(home, ".claude", "tasks", sessionId, `${taskId}.json`)

      await mkdir(join(home, ".claude", "tasks", sessionId), { recursive: true })
      await mkdir(repoCwd, { recursive: true })
      await writeFile(
        taskPath,
        JSON.stringify({
          id: taskId,
          subject: "Finish task",
          description: "desc",
          status: "in_progress",
          statusChangedAt: new Date().toISOString(),
          elapsedMs: 0,
          blocks: [],
          blockedBy: [],
        })
      )

      const prevHome = process.env.HOME
      process.env.HOME = home
      try {
        await runTasks(
          ["status", taskId, "completed", "--session", sessionId, "--evidence", "note:completed"],
          repoCwd
        )
      } finally {
        if (prevHome === undefined) {
          delete process.env.HOME
        } else {
          process.env.HOME = prevHome
        }
      }

      const updated = JSON.parse(await readFile(taskPath, "utf8")) as { status: string }
      expect(updated.status).toBe("completed")
    })
  })
})

describe("task timing fields (#267)", () => {
  it("sets startedAt when a task enters in_progress", async () => {
    await serialEnv(async () => {
      const home = join(TMP, "issue-267-home-started-at")
      const repoCwd = join(TMP, "issue-267-repo-started-at")
      const sessionId = "66666666-aaaa-bbbb-cccc-000000000001"
      const taskId = "1"
      const taskPath = join(home, ".claude", "tasks", sessionId, `${taskId}.json`)

      await mkdir(join(home, ".claude", "tasks", sessionId), { recursive: true })
      await mkdir(repoCwd, { recursive: true })
      await writeFile(
        taskPath,
        JSON.stringify({
          id: taskId,
          subject: "Start task timing",
          description: "desc",
          status: "pending",
          startedAt: null,
          completedAt: null,
          statusChangedAt: new Date().toISOString(),
          elapsedMs: 0,
          blocks: [],
          blockedBy: [],
        })
      )

      const prevHome = process.env.HOME
      process.env.HOME = home
      try {
        await expect(
          runTasks(["status", taskId, "in_progress", "--session", sessionId], repoCwd)
        ).resolves.toBeUndefined()
      } finally {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
      }

      const updated = JSON.parse(await readFile(taskPath, "utf8")) as {
        status: string
        startedAt: number | null
        completedAt: number | null
      }
      expect(updated.status).toBe("in_progress")
      expect(typeof updated.startedAt).toBe("number")
      expect(updated.completedAt).toBeNull()
    })
  })

  it("sets completedAt when a task enters completed", async () => {
    await serialEnv(async () => {
      const home = join(TMP, "issue-267-home-completed-at")
      const repoCwd = join(TMP, "issue-267-repo-completed-at")
      const sessionId = "77777777-aaaa-bbbb-cccc-000000000001"
      const taskId = "1"
      const taskPath = join(home, ".claude", "tasks", sessionId, `${taskId}.json`)
      const startedAt = Date.now() - 60_000

      await mkdir(join(home, ".claude", "tasks", sessionId), { recursive: true })
      await mkdir(repoCwd, { recursive: true })
      await writeFile(
        taskPath,
        JSON.stringify({
          id: taskId,
          subject: "Finish task timing",
          description: "desc",
          status: "in_progress",
          startedAt,
          completedAt: null,
          statusChangedAt: new Date(startedAt).toISOString(),
          elapsedMs: 0,
          blocks: [],
          blockedBy: [],
        })
      )

      const prevHome = process.env.HOME
      process.env.HOME = home
      try {
        await runTasks(
          [
            "status",
            taskId,
            "completed",
            "--session",
            sessionId,
            "--evidence",
            "note:completed with timing",
          ],
          repoCwd
        )
      } finally {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
      }

      const updated = JSON.parse(await readFile(taskPath, "utf8")) as {
        status: string
        startedAt: number | null
        completedAt: number | null
        completionTimestamp?: string
      }
      expect(updated.status).toBe("completed")
      expect(updated.startedAt).toBe(startedAt)
      expect(typeof updated.completedAt).toBe("number")
      expect(updated.completedAt).toBeGreaterThanOrEqual(startedAt)
      expect(updated.completionTimestamp).toBeTruthy()
    })
  })
})

describe("native task recovery paths (#271)", () => {
  it("complete creates placeholder stub when --subject is omitted", async () => {
    await serialEnv(async () => {
      const home = join(TMP, "issue-271-home-complete-placeholder")
      const repoCwd = join(TMP, "issue-271-repo-complete-placeholder")
      const sessionId = "44444444-aaaa-bbbb-cccc-000000000001"
      const taskId = "42"
      const taskPath = join(home, ".claude", "tasks", sessionId, `${taskId}.json`)

      await mkdir(join(home, ".claude", "tasks", sessionId), { recursive: true })
      await mkdir(repoCwd, { recursive: true })

      const prevHome = process.env.HOME
      process.env.HOME = home
      try {
        await expect(
          runTasks(
            [
              "complete",
              taskId,
              "--session",
              sessionId,
              "--state",
              "developing",
              "--evidence",
              "note:completed from recovery",
            ],
            repoCwd
          )
        ).resolves.toBeUndefined()
      } finally {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
      }

      const recovered = JSON.parse(await readFile(taskPath, "utf8")) as {
        subject: string
        status: string
        completionEvidence?: string
      }
      expect(recovered.subject).toBe(`Task #${taskId}`)
      expect(recovered.status).toBe("completed")
      expect(recovered.completionEvidence).toBe("note:completed from recovery")
    })
  })

  it("status creates stub from --subject for missing task", async () => {
    await serialEnv(async () => {
      const home = join(TMP, "issue-271-home-status")
      const repoCwd = join(TMP, "issue-271-repo-status")
      const sessionId = "66666666-aaaa-bbbb-cccc-000000000001"
      const taskId = "88"
      const taskPath = join(home, ".claude", "tasks", sessionId, `${taskId}.json`)

      await mkdir(join(home, ".claude", "tasks", sessionId), { recursive: true })
      await mkdir(repoCwd, { recursive: true })

      const prevHome = process.env.HOME
      process.env.HOME = home
      try {
        await expect(
          runTasks(
            [
              "status",
              taskId,
              "completed",
              "--session",
              sessionId,
              "--subject",
              "Recovered status task",
              "--state",
              "developing",
              "--evidence",
              "note:status recovered",
            ],
            repoCwd
          )
        ).resolves.toBeUndefined()
      } finally {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
      }

      const recovered = JSON.parse(await readFile(taskPath, "utf8")) as {
        subject: string
        status: string
      }
      expect(recovered.subject).toBe("Recovered status task")
      expect(recovered.status).toBe("completed")
    })
  })

  it("update creates stub from --subject for missing task", async () => {
    await serialEnv(async () => {
      const home = join(TMP, "issue-271-home-update")
      const repoCwd = join(TMP, "issue-271-repo-update")
      const sessionId = "77777777-aaaa-bbbb-cccc-000000000001"
      const taskId = "99"
      const taskPath = join(home, ".claude", "tasks", sessionId, `${taskId}.json`)

      await mkdir(join(home, ".claude", "tasks", sessionId), { recursive: true })
      await mkdir(repoCwd, { recursive: true })

      const prevHome = process.env.HOME
      process.env.HOME = home
      try {
        await expect(
          runTasks(
            [
              "update",
              taskId,
              "--session",
              sessionId,
              "--subject",
              "Recovered update task",
              "--description",
              "Recovered description",
              "--status",
              "pending",
            ],
            repoCwd
          )
        ).resolves.toBeUndefined()
      } finally {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
      }

      const recovered = JSON.parse(await readFile(taskPath, "utf8")) as {
        subject: string
        description: string
        status: string
      }
      expect(recovered.subject).toBe("Recovered update task")
      expect(recovered.description).toBe("Recovered description")
      expect(recovered.status).toBe("pending")
    })
  })
})

describe("recovered task output", () => {
  it("explains recovered sessions when task files have no matching transcript", async () => {
    await serialEnv(async () => {
      const home = join(TMP, "recovered-task-output-home")
      const repoCwd = join(TMP, "recovered-task-output-repo")
      const sessionId = "88888888-aaaa-bbbb-cccc-000000000001"

      await mkdir(repoCwd, { recursive: true })
      await mkdir(join(home, ".claude", "tasks", sessionId), { recursive: true })
      await writeFile(
        join(home, ".claude", "tasks", sessionId, "1.json"),
        JSON.stringify({
          id: "1",
          subject: "Recovered list task",
          description: "desc",
          status: "pending",
          blocks: [],
          blockedBy: [],
        })
      )

      const prevHome = process.env.HOME
      process.env.HOME = home

      const logs: string[] = []
      const origLog = console.log
      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "))

      try {
        await runTasks(["--all-sessions"], repoCwd)
      } finally {
        console.log = origLog
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
      }

      const output = logs.join("\n")
      expect(output).toContain("[recovered]")
      expect(output).toContain(
        "Recovered from task files without a matching project session transcript."
      )
    })
  })
})

describe("native task tool guard", () => {
  it("blocks list invocation inside Claude Code", async () => {
    await serial(async () => {
      const home = join(TMP, "native-task-guard-claude-home")
      const result = await runTasksCli({
        HOME: home,
        CLAUDECODE: "1",
        CODEX_MANAGED_BY_NPM: undefined,
        CODEX_THREAD_ID: undefined,
      })
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('"swiz tasks" (list) is not available inside Claude Code.')
    })
  })

  it("allows list invocation inside Codex CLI now that native planning is retired", async () => {
    await serial(async () => {
      const home = join(TMP, "native-task-guard-codex-home")
      // Codex has tasksEnabled=false now that update_plan is retired; "swiz tasks"
      // is allowed inside Codex sessions because no native planning surface exists.
      const result = await runTasksCli(
        {
          HOME: home,
          CLAUDECODE: undefined,
          CODEX_MANAGED_BY_NPM: "1",
          CODEX_THREAD_ID: "test-thread",
        },
        async (cwd) => {
          const sessionId = "codex-native-task-session"
          const projectKey = projectKeyFromCwd(cwd)
          await mkdir(join(home, ".codex", "tasks", sessionId), { recursive: true })
          await mkdir(join(home, ".codex", "projects", projectKey), { recursive: true })
          await writeFile(
            join(home, ".codex", "tasks", sessionId, "1.json"),
            JSON.stringify({
              id: "1",
              subject: "Codex list task",
              description: "desc",
              status: "pending",
              blocks: [],
              blockedBy: [],
            })
          )
          await writeFile(
            join(home, ".codex", "projects", projectKey, `${sessionId}.jsonl`),
            `${JSON.stringify({ type: "user", cwd })}\n`
          )
        }
      )
      expect(result.exitCode).toBe(0)
    })
  })
})

describe("tasks adopt command", () => {
  it("prints a message explaining that adopting tasks is gone", async () => {
    const origError = console.error
    let errorOutput = ""
    console.error = (msg: string) => {
      errorOutput += msg
    }
    const prevExitCode = process.exitCode
    try {
      await tasksCommand.run(["adopt"])
      expect(process.exitCode).toBe(1)
      expect(errorOutput).toContain("Adopting tasks is no longer supported")
    } finally {
      console.error = origError
      process.exitCode = prevExitCode
    }
  })
})

describe("task transition validator (#302)", () => {
  const { validateTransition } = require("../../src/tasks/task-service.ts") as {
    validateTransition: (old: string, next: string) => string | null
  }

  it("allows pending → in_progress", () => {
    expect(validateTransition("pending", "in_progress")).toBeNull()
  })

  it("allows in_progress → completed", () => {
    expect(validateTransition("in_progress", "completed")).toBeNull()
  })

  it("rejects pending → completed", () => {
    const error = validateTransition("pending", "completed")
    expect(error).not.toBeNull()
    expect(error).toContain("in_progress")
  })

  it("allows completed → in_progress (reopen)", () => {
    expect(validateTransition("completed", "in_progress")).toBeNull()
  })

  it("allows pending → cancelled", () => {
    expect(validateTransition("pending", "cancelled")).toBeNull()
  })

  it("allows same-status no-op", () => {
    expect(validateTransition("pending", "pending")).toBeNull()
    expect(validateTransition("in_progress", "in_progress")).toBeNull()
  })

  it("allows in_progress → pending (park unfinished work)", () => {
    expect(validateTransition("in_progress", "pending")).toBeNull()
  })

  it("names the allowed targets instead of the completion hint for a non-completion move", () => {
    const error = validateTransition("completed", "pending")
    expect(error).toContain("Allowed from completed: in_progress.")
    expect(error).not.toContain("before they can be completed")
  })
})

// Several tests invoke the tasks command body in-process (runTasks), which sets
// `process.exitCode = 1` on its error branches as a CLI side effect. That value
// lingers in the shared test process, so `bun test` exits 1 even with zero test
// failures — which fails the pre-push hook when this file is in the targeted
// scope. Bun derives the real suite exit code from its own failure tally after
// afterAll hooks run, so clearing the leaked code here never masks a genuine
// failure; it only removes the stray CLI side effect (#680).
afterAll(() => {
  process.exitCode = 0
})
