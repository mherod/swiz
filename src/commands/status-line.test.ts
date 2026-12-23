import { afterEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, statSync } from "node:fs"
import { mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { projectKeyFromCwd } from "../project-key.ts"
import { DEFAULT_SETTINGS } from "../settings.ts"
import { getRecentlyInvokedSkillsForCurrentSession } from "../skill-utils.ts"
import { findTaskStoreForSession } from "../task-roots.ts"
import { acquireEnvLock, releaseEnvLockFn, useTempDir } from "../utils/test-utils.ts"
import {
  buildSettingsFlags,
  buildTaskCountsFromTasks,
  computeReadsPerMinute,
  computeSessionStatusSnapshot,
  computeWantedLevel,
  computeWarmStatusLineSnapshot,
  displayedSkills,
  formatActiveSkillsSegment,
  formatCountSegment,
  formatExecStatsSegment,
  formatFileOwnershipSegment,
  formatGitHubCiSegment,
  formatProjectState,
  formatQueuedSteersSegment,
  formatReadRateSegment,
  formatTaskCountSegment,
  getContextStatsPath,
  readContextStats,
  readRecentTranscriptLines,
  renderStatusLineFromSnapshot,
  renderWantedStars,
  summarizeGitHubCiRuns,
  updateContextStats,
} from "./status-line.ts"

const tmp = useTempDir("swiz-status-line-")

describe("warm session status snapshots", () => {
  it("resolves the provider once and shares one recent read between skills and read rate", async () => {
    const calls = { find: 0, lines: 0, recent: 0 }
    const use = (name: string, input: object) =>
      JSON.stringify({
        type: "assistant",
        timestamp: new Date().toISOString(),
        message: { role: "assistant", content: [{ type: "tool_use", name, input }] },
      })
    const snapshot = await computeSessionStatusSnapshot("/project", "session-1", {
      findSessions: async () => {
        calls.find++
        return [{ id: "session-1", path: "/transcript.jsonl", provider: "codex", mtime: 1 }]
      },
      readLines: async () => {
        calls.lines++
        return []
      },
      readRecentLines: async () => {
        calls.recent++
        return [use("Skill", { skill: "morning-standup" }), use("Read", { file_path: "/a.ts" })]
      },
    })

    expect(snapshot).toEqual({
      sessionPath: "/transcript.jsonl",
      activeSkills: ["morning-standup"],
      infractionWantedLevel: 0,
      readsPerMinute: 1,
    })
    expect(calls).toEqual({ find: 1, lines: 1, recent: 1 })
  })

  it("keeps recently used skills visible after a compaction", async () => {
    const dir = makeTempProject()
    const path = join(dir, "session.jsonl")
    const skillUse = (skill: string, ageMs: number) => ({
      type: "assistant",
      timestamp: new Date(Date.now() - ageMs).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "tool_use", name: "Skill", input: { skill } }],
      },
    })
    const lines = [
      skillUse("expired", 60 * 60_000),
      skillUse("plugg-reporting:reporting", 5000),
      { type: "system", subtype: "compact_boundary", timestamp: new Date().toISOString() },
      { type: "user", message: { role: "user", content: "Summary of earlier work" } },
    ]
    await Bun.write(path, lines.map((line) => JSON.stringify(line)).join("\n"))
    expect(displayedSkills(await readRecentTranscriptLines(path))).toEqual([
      "plugg-reporting:reporting",
    ])
    // Gates still require the skill to be loaded again after compaction.
    expect(await getRecentlyInvokedSkillsForCurrentSession(path)).toEqual([])
  })

  it("keeps recent skills visible through a burst of tool calls", async () => {
    const path = join(makeTempProject(), "session.jsonl")
    const timestamp = new Date().toISOString()
    const toolUse = (name: string, input: object) => ({
      type: "assistant",
      timestamp,
      message: { role: "assistant", content: [{ type: "tool_use", name, input }] },
    })
    // Hosts log each tool result as a user entry, which the gates' turn limit counts.
    const burst = Array.from({ length: 40 }, () => [
      { type: "user", timestamp, message: { role: "user", content: [{ type: "tool_result" }] } },
      toolUse("Bash", { command: "ls" }),
    ]).flat()
    const skills = ["push", "commit", "push"].map((skill) => toolUse("Skill", { skill }))
    const lines = [...skills, ...burst]
    await Bun.write(path, lines.map((line) => JSON.stringify(line)).join("\n"))
    // Newest first, so the capped segment hides the oldest.
    expect(displayedSkills(await readRecentTranscriptLines(path))).toEqual(["push", "commit"])
    expect(await getRecentlyInvokedSkillsForCurrentSession(path)).toEqual([])
  })

  it("uses a cached infraction level without rereading the transcript", async () => {
    let reads = 0
    const wantedLevel = await computeWantedLevel(
      { wantedLevel: 1, infractionWantedLevel: 2 } as never,
      null,
      "/transcript.jsonl",
      async () => {
        reads++
        return []
      }
    )

    expect(wantedLevel).toBe(2)
    expect(reads).toBe(0)
  })
})

function makeTempProject(): string {
  return mkdtempSync(join(tmpdir(), "swiz-ctx-stats-test-"))
}

describe("computeReadsPerMinute", () => {
  const toolLine = (timestamp: string, name: string, input: Record<string, unknown>) =>
    JSON.stringify({
      type: "assistant",
      timestamp,
      message: { role: "assistant", content: [{ type: "tool_use", id: timestamp, name, input }] },
    })
  const start = Date.parse("2026-10-06T12:00:00.000Z")

  it("counts distinct files read in the last 60 seconds only", () => {
    const lines = [
      toolLine("2026-10-06T12:00:00.000Z", "Read", { file_path: "/old.ts" }),
      toolLine("2026-10-06T12:01:10.000Z", "Read", { file_path: "/a.ts" }),
      toolLine("2026-10-06T12:01:20.000Z", "Bash", { command: "sed -n 1,9p /b.ts" }),
      toolLine("2026-10-06T12:01:30.000Z", "Bash", { command: "cat /a.ts" }),
      toolLine("2026-10-06T12:01:40.000Z", "Edit", { file_path: "/c.ts" }),
    ]
    expect(computeReadsPerMinute(lines, start + 2 * 60_000)).toBe(2)
  })

  it("counts a file read by absolute and relative path once", () => {
    const lines = [
      toolLine("2026-10-06T12:00:10.000Z", "Read", { file_path: "/repo/src/a.ts" }),
      toolLine("2026-10-06T12:00:20.000Z", "Bash", { command: "cat src/a.ts" }),
    ]
    expect(computeReadsPerMinute(lines, start + 30_000, "/repo")).toBe(1)
  })

  it("is zero once the reads are more than a minute old", () => {
    const lines = [toolLine("2026-10-06T12:00:00.000Z", "Read", { file_path: "/a.ts" })]
    expect(computeReadsPerMinute(lines, start + 30_000)).toBe(1)
    expect(computeReadsPerMinute(lines, start + 61_000)).toBe(0)
  })

  it("is zero with no reads", () => {
    expect(computeReadsPerMinute([], start)).toBe(0)
  })
})

describe("formatFileOwnershipSegment", () => {
  const plain = (s: string) =>
    s.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "")

  it("shows owning sessions, owned and unowned totals", () => {
    expect(plain(formatFileOwnershipSegment({ sessions: 2, owned: 5, unowned: 3 }))).toBe(
      "👥 2 sessions · 5 owned · 3 unowned"
    )
  })

  it("omits zero counts", () => {
    expect(plain(formatFileOwnershipSegment({ sessions: 1, owned: 6, unowned: 0 }))).toBe(
      "👥 1 session · 6 owned"
    )
    expect(plain(formatFileOwnershipSegment({ sessions: 0, owned: 0, unowned: 3 }))).toBe(
      "3 unowned"
    )
  })

  it("hides on a clean tree or unknown ownership", () => {
    expect(formatFileOwnershipSegment({ sessions: 0, owned: 0, unowned: 0 })).toBe("")
    expect(formatFileOwnershipSegment(null)).toBe("")
  })
})

describe("formatReadRateSegment", () => {
  it("renders the count and hides zero or unknown", () => {
    expect(formatReadRateSegment(6)).toContain("📖 6")
    expect(formatReadRateSegment(0)).toBe("")
    expect(formatReadRateSegment(null)).toBe("")
  })
})

describe("readContextStats", () => {
  it("returns null when no stats file exists", async () => {
    const dir = makeTempProject()
    expect(await readContextStats(dir)).toBeNull()
  })

  it("returns null for corrupt JSON", async () => {
    const dir = makeTempProject()
    const statsPath = getContextStatsPath(dir)
    mkdirSync(join(dir, ".swiz"), { recursive: true })
    await Bun.write(statsPath, "not-json")
    expect(await readContextStats(dir)).toBeNull()
  })

  it("returns null for invalid schema (missing fields)", async () => {
    const dir = makeTempProject()
    const statsPath = getContextStatsPath(dir)
    mkdirSync(join(dir, ".swiz"), { recursive: true })
    await Bun.write(statsPath, JSON.stringify({ minPct: 10 }))
    expect(await readContextStats(dir)).toBeNull()
  })

  it("returns null for zero values", async () => {
    const dir = makeTempProject()
    const statsPath = getContextStatsPath(dir)
    mkdirSync(join(dir, ".swiz"), { recursive: true })
    await Bun.write(statsPath, JSON.stringify({ minPct: 0, maxPct: 50 }))
    expect(await readContextStats(dir)).toBeNull()
  })

  it("reads valid stats", async () => {
    const dir = makeTempProject()
    const statsPath = getContextStatsPath(dir)
    mkdirSync(join(dir, ".swiz"), { recursive: true })
    await Bun.write(statsPath, JSON.stringify({ minPct: 15, maxPct: 85 }))
    const stats = await readContextStats(dir)
    expect(stats).toEqual({ minPct: 15, maxPct: 85 })
  })
})

describe("updateContextStats", () => {
  it("initializes both min and max on first non-zero observation", async () => {
    const dir = makeTempProject()
    const stats = await updateContextStats(dir, 42)
    expect(stats).toEqual({ minPct: 42, maxPct: 42 })
    expect(await readContextStats(dir)).toEqual({ minPct: 42, maxPct: 42 })
  })

  it("ignores 0% and returns existing stats", async () => {
    const dir = makeTempProject()
    await updateContextStats(dir, 50)
    const stats = await updateContextStats(dir, 0)
    expect(stats).toEqual({ minPct: 50, maxPct: 50 })
  })

  it("ignores 0% when no prior stats exist", async () => {
    const dir = makeTempProject()
    const stats = await updateContextStats(dir, 0)
    expect(stats).toBeNull()
  })

  it("updates min when smaller value observed", async () => {
    const dir = makeTempProject()
    await updateContextStats(dir, 50)
    const stats = await updateContextStats(dir, 20)
    expect(stats).toEqual({ minPct: 20, maxPct: 50 })
  })

  it("updates max when larger value observed", async () => {
    const dir = makeTempProject()
    await updateContextStats(dir, 50)
    const stats = await updateContextStats(dir, 90)
    expect(stats).toEqual({ minPct: 50, maxPct: 90 })
  })

  it("does not change extremes when value is within range", async () => {
    const dir = makeTempProject()
    await updateContextStats(dir, 20)
    await updateContextStats(dir, 80)
    const stats = await updateContextStats(dir, 50)
    expect(stats).toEqual({ minPct: 20, maxPct: 80 })
  })

  it("does not rewrite the stats file when the value stays within the current range", async () => {
    const dir = makeTempProject()
    await updateContextStats(dir, 20)
    await updateContextStats(dir, 80)

    const statsPath = getContextStatsPath(dir)
    const before = statSync(statsPath).mtimeMs

    await Bun.sleep(5)
    const stats = await updateContextStats(dir, 50)
    const after = statSync(statsPath).mtimeMs

    expect(stats).toEqual({ minPct: 20, maxPct: 80 })
    expect(after).toBe(before)
  })

  it("creates .swiz directory if missing", async () => {
    const dir = makeTempProject()
    await updateContextStats(dir, 33)
    const stats = await readContextStats(dir)
    expect(stats).toEqual({ minPct: 33, maxPct: 33 })
  })
})

describe("formatCountSegment", () => {
  it("returns null for zero count", () => {
    expect(formatCountSegment(0, "issue", "issues", 10, 25)).toBeNull()
  })

  it("returns null for zero PR count", () => {
    expect(formatCountSegment(0, "PR", "PRs", 5, 12)).toBeNull()
  })

  it("renders singular label for count of 1", () => {
    const result = formatCountSegment(1, "issue", "issues", 10, 25)
    expect(result).not.toBeNull()
    expect(result).toContain("1 issue")
    expect(result).not.toContain("issues")
  })

  it("renders plural label for count > 1", () => {
    const result = formatCountSegment(3, "PR", "PRs", 5, 12)
    expect(result).not.toBeNull()
    expect(result).toContain("3 PRs")
  })
})

describe("formatProjectState", () => {
  it("returns null for null state", () => {
    expect(formatProjectState(null)).toBeNull()
  })

  it("returns null for undefined state", () => {
    expect(formatProjectState(undefined)).toBeNull()
  })

  it("renders 'developing' state", () => {
    const result = formatProjectState("developing")
    expect(result).not.toBeNull()
    expect(result).toContain("developing")
  })

  it("renders 'planning' state", () => {
    const result = formatProjectState("planning")
    expect(result).not.toBeNull()
    expect(result).toContain("planning")
  })
})

describe("buildSettingsFlags", () => {
  function stripAnsi(text: string): string {
    const esc = String.fromCharCode(27)
    return text.replace(new RegExp(`${esc}\\[[0-9;]*m`, "g"), "")
  }

  it("returns no flags for default settings", () => {
    expect(buildSettingsFlags({ ...DEFAULT_SETTINGS, source: "global" })).toEqual([])
  })

  it("renders high-signal non-default toggles", () => {
    const flags = buildSettingsFlags({
      ...DEFAULT_SETTINGS,
      collaborationMode: "team",
      prMergeMode: false,
      pushGate: true,
      strictNoDirectMain: true,
      sandboxedEdits: false,
      source: "global",
    })
    const normalized = flags.map(stripAnsi).join(" ")

    expect(normalized).toContain("team")
    expect(normalized).toContain("pr-merge:off")
    expect(normalized).toContain("push-gate:on")
    expect(normalized).toContain("direct-main:off")
    expect(normalized).toContain("sandbox:off")
  })

  it("renders relaxed-collab collaboration mode", () => {
    const flags = buildSettingsFlags({
      ...DEFAULT_SETTINGS,
      collaborationMode: "relaxed-collab",
      source: "global",
    })
    const normalized = flags.map(stripAnsi).join(" ")
    expect(normalized).toContain("relaxed-collab")
  })

  it("shows catch-all count for uncovered non-default settings", () => {
    const flags = buildSettingsFlags({
      ...DEFAULT_SETTINGS,
      critiquesEnabled: false,
      source: "global",
    })
    const normalized = flags.map(stripAnsi).join(" ")
    expect(normalized).toContain("+1 cfg")
  })

  it("does not show catch-all when all uncovered settings are default", () => {
    const flags = buildSettingsFlags({
      ...DEFAULT_SETTINGS,
      collaborationMode: "team",
      source: "global",
    })
    const normalized = flags.map(stripAnsi).join(" ")
    expect(normalized).not.toContain("cfg")
  })

  it("catch-all count excludes already-covered settings", () => {
    const flags = buildSettingsFlags({
      ...DEFAULT_SETTINGS,
      collaborationMode: "team", // covered — should NOT be counted in catch-all
      critiquesEnabled: false, // uncovered — should appear in count
      source: "global",
    })
    const normalized = flags.map(stripAnsi).join(" ")
    expect(normalized).toContain("team")
    expect(normalized).toContain("+1 cfg")
  })
})

describe("renderStatusLineFromSnapshot", () => {
  const baseSnapshot = {
    shortCwd: "swiz",
    gitInfo: "✦ main",
    gitBranch: "main",
    activeSegments: [],
    ciState: "none" as const,
    ciLabel: "",
    issueCount: 2,
    prCount: 1,
    fetchStatus: "ok" as const,
    reviewDecision: "",
    commentCount: 0,
    projectState: "developing" as const,
    settingsParts: [],
  }

  it("renders a stable three-line output shape from warm snapshots", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-sonnet" } },
      snapshot: baseSnapshot,
      ctxPct: 50,
      ctxTokens: 1200,
      ctxStats: { minPct: 40, maxPct: 80 },
      timeOffset: 0,
    })
    const lines = out.split("\n")
    expect(lines.length).toBe(3)
  })

  it("respects segment gating semantics from snapshot activeSegments", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: { ...baseSnapshot, activeSegments: ["model"] },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).toContain("model")
    expect(out).not.toContain("backlog")
    expect(out).not.toContain("state")
  })

  it("threads wantedLevel through to the task segment as stars", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-sonnet" } },
      snapshot: baseSnapshot,
      taskCounts: { total: 5, incomplete: 3, pending: 2, inProgress: 1 },
      wantedLevel: 2,
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).toContain("★★")
  })

  it("falls back to the daemon-surfaced snapshot.wantedLevel when no opt is passed", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-sonnet" } },
      snapshot: { ...baseSnapshot, wantedLevel: 1 },
      taskCounts: { total: 3, incomplete: 1, pending: 0, inProgress: 1 },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).toContain("★")
  })

  it("renders the current CI status when present", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: { ...baseSnapshot, ciState: "pending", ciLabel: "running" },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).toContain("ci")
    expect(out).toContain("running")
  })

  it("does not render CI when snapshot.ignoreCi is set", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: {
        ...baseSnapshot,
        ignoreCi: true,
        ciState: "pending",
        ciLabel: "running",
      },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).not.toContain("running")
    const line1 = out.split("\n")[0] ?? ""
    expect(line1).not.toMatch(/\bci\b/i)
  })

  it("renders daemon metrics when the segment is enabled and project metrics exist", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: { ...baseSnapshot, activeSegments: ["metrics"] },
      daemonMetrics: { uptimeHuman: "4m 12s", totalDispatches: 18 },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })

    expect(out).toContain("metrics")
    expect(out).toContain("4m 12s")
    expect(out).toContain("18")
    expect(out).toContain("dispatches")
  })

  it("suppresses daemon metrics when no project dispatches have been recorded", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: { ...baseSnapshot, activeSegments: ["metrics"] },
      daemonMetrics: { uptimeHuman: "0s", totalDispatches: 0 },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })

    expect(out).not.toContain("metrics")
    expect(out).not.toContain("dispatches")
  })

  it("renders metrics when local settings include the segment", async () => {
    const home = await tmp.create()
    const cwd = await tmp.create()
    await Bun.write(
      join(home, ".swiz", "settings.json"),
      JSON.stringify({ statusLineSegments: ["metrics"] })
    )
    await acquireEnvLock()
    const previousHome = process.env.HOME
    let snapshot: Awaited<ReturnType<typeof computeWarmStatusLineSnapshot>>
    try {
      process.env.HOME = home
      snapshot = await computeWarmStatusLineSnapshot(cwd, "debug-session")
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      releaseEnvLockFn()
    }
    expect(snapshot.activeSegments).toEqual(["metrics"])
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot,
      daemonMetrics: { uptimeHuman: "1h 00m 00s", totalDispatches: 12 },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })

    expect(out).toContain("metrics")
    expect(out).toContain("12")
    expect(out).toContain("dispatches")
  })
})

describe("summarizeGitHubCiRuns", () => {
  const baseRun = {
    status: "completed",
    conclusion: "success",
    workflowName: "CI",
    createdAt: "2026-03-12T12:00:00Z",
    event: "push",
  }

  it("returns null for empty data", () => {
    expect(summarizeGitHubCiRuns([])).toBeNull()
  })

  it("reports running when any latest workflow is active", () => {
    const summary = summarizeGitHubCiRuns([
      { ...baseRun, status: "in_progress", conclusion: "" },
      { ...baseRun, workflowName: "Lint", createdAt: "2026-03-12T12:01:00Z" },
    ])
    expect(summary).toEqual({ state: "pending", label: "running" })
  })

  it("reports failed when the latest workflow conclusion failed", () => {
    const summary = summarizeGitHubCiRuns([{ ...baseRun, conclusion: "failure" }])
    expect(summary).toEqual({ state: "failure", label: "failed" })
  })

  it("reports passing when all latest workflows succeeded", () => {
    const summary = summarizeGitHubCiRuns([
      baseRun,
      { ...baseRun, workflowName: "Lint", createdAt: "2026-03-12T12:01:00Z" },
    ])
    expect(summary).toEqual({ state: "success", label: "passing" })
  })

  it("ignores workflow_run and dynamic events", () => {
    const summary = summarizeGitHubCiRuns([
      { ...baseRun, event: "workflow_run", conclusion: "failure" },
      { ...baseRun, event: "dynamic", conclusion: "failure", createdAt: "2026-03-12T12:01:00Z" },
    ])
    expect(summary).toBeNull()
  })

  it("selects the newest run by databaseId when store-served fields are blank (#712)", () => {
    // SQLite-served branch CI shape: workflowName/createdAt/event all "",
    // persisted sorted by databaseId ascending, newest (highest id) failing.
    const summary = summarizeGitHubCiRuns([
      {
        databaseId: 100,
        status: "completed",
        conclusion: "success",
        workflowName: "",
        createdAt: "",
        event: "",
      },
      {
        databaseId: 200,
        status: "completed",
        conclusion: "failure",
        workflowName: "",
        createdAt: "",
        event: "",
      },
    ])
    expect(summary).toEqual({ state: "failure", label: "failed" })
  })

  it("reports passing when the newest unnamed run succeeded after an older cancelled run", () => {
    const run = (databaseId: number, conclusion: string) => ({
      databaseId,
      status: "completed",
      conclusion,
      workflowName: "",
      createdAt: "",
      event: "",
    })
    const summary = summarizeGitHubCiRuns([
      run(100, "success"),
      run(200, "cancelled"),
      run(300, "success"),
    ])
    expect(summary).toEqual({ state: "success", label: "passing" })
  })
})

describe("formatTaskCountSegment", () => {
  it("returns empty string when no tasks", () => {
    expect(formatTaskCountSegment(null)).toBe("")
    expect(formatTaskCountSegment({ total: 0, incomplete: 0, pending: 0, inProgress: 0 })).toBe("")
  })

  it("renders in_progress, pending, and completed symbols", () => {
    const seg = formatTaskCountSegment({ total: 5, incomplete: 3, pending: 2, inProgress: 1 })
    expect(seg).toContain("✔✔") // 2 completed
    expect(seg).toContain("◼") // 1 in_progress
    expect(seg).toContain("◻◻") // 2 pending
    expect(seg).toContain("👍") // governance healthy: ≥1 inProgress, ≥1 pending, ≥2 incomplete
  })

  it("shows warning when governance thresholds not met", () => {
    // only in_progress tasks, no pending buffer
    const seg = formatTaskCountSegment({ total: 1, incomplete: 1, pending: 0, inProgress: 1 })
    expect(seg).toContain("⚠️")
    expect(seg).not.toContain("👍")
    expect(seg).not.toContain("👎")
  })

  it("shows no indicator when all tasks are done", () => {
    const seg = formatTaskCountSegment({ total: 2, incomplete: 0, pending: 0, inProgress: 0 })
    expect(seg).not.toContain("👍")
    expect(seg).not.toContain("👎")
  })

  it("appends duration label after governance indicator when provided", () => {
    const counts = { total: 5, incomplete: 3, pending: 2, inProgress: 1 }
    const seg = formatTaskCountSegment(counts, "5m")
    expect(seg).toContain("👍")
    expect(seg).toContain("5m")
    const segDown = formatTaskCountSegment(
      { total: 1, incomplete: 1, pending: 0, inProgress: 1 },
      "12s"
    )
    expect(segDown).toContain("⚠️")
    expect(segDown).toContain("12s")
  })

  it("renderWantedStars shows a dim empty meter when clear (always visible)", () => {
    expect(renderWantedStars(0)).toContain("☆☆☆")
    expect(renderWantedStars(0)).not.toContain("★")
    expect(renderWantedStars(0)).not.toContain("🚨")
    expect(renderWantedStars(null)).toContain("☆☆☆")
  })

  it("renderWantedStars shows a prominent siren + filled stars when raised", () => {
    expect(renderWantedStars(1)).toContain("🚨")
    expect(renderWantedStars(1)).toContain("★☆☆") // 1 filled of 3
    expect(renderWantedStars(2)).toContain("★★☆")
    expect(renderWantedStars(5)).toContain("★★★") // capped at 3
    expect(renderWantedStars(5)).not.toContain("★★★★")
  })

  it("upgrades to clapping emoji when good compliance has been held for ≥2 minutes", () => {
    const counts = { total: 5, incomplete: 3, pending: 2, inProgress: 1 }
    const seg = formatTaskCountSegment(counts, "2m", 120)
    expect(seg).toContain("👏")
    expect(seg).not.toContain("👍")
    expect(seg).toContain("2m")
  })

  it("keeps thumbs-up when good compliance is under 2 minutes", () => {
    const counts = { total: 5, incomplete: 3, pending: 2, inProgress: 1 }
    const seg = formatTaskCountSegment(counts, "1m", 119)
    expect(seg).toContain("👍")
    expect(seg).not.toContain("👏")
  })

  it("shows indicator without duration when label is null", () => {
    const seg = formatTaskCountSegment({ total: 5, incomplete: 3, pending: 2, inProgress: 1 }, null)
    expect(seg).toContain("👍")
    expect(seg).not.toContain("null")
  })

  it("renders all ✔ ticks when done count is at the cap", () => {
    const seg = formatTaskCountSegment({ total: 10, incomplete: 0, pending: 0, inProgress: 0 })
    const tickCount = (seg.match(/✔/g) ?? []).length
    expect(tickCount).toBe(10)
    expect(seg).not.toContain("⋯")
    expect(seg).not.toContain("+")
  })

  it("truncates ✔ ticks to 10 with overflow indicator when done > 10", () => {
    const seg = formatTaskCountSegment({ total: 15, incomplete: 0, pending: 0, inProgress: 0 })
    const tickCount = (seg.match(/✔/g) ?? []).length
    expect(tickCount).toBe(10)
    expect(seg).toContain("⋯")
    expect(seg).toContain("+5")
  })

  it("preserves overflow indicator alongside other counters", () => {
    const seg = formatTaskCountSegment({ total: 14, incomplete: 3, pending: 2, inProgress: 1 })
    const tickCount = (seg.match(/✔/g) ?? []).length
    expect(tickCount).toBe(10)
    expect(seg).toContain("+1") // 11 done → 1 overflow
    expect(seg).toContain("◼")
    expect(seg).toContain("◻◻")
    expect(seg).toContain("👍")
  })

  it("caps ◼ in_progress ticks at 10 with overflow indicator", () => {
    const seg = formatTaskCountSegment({ total: 14, incomplete: 14, pending: 0, inProgress: 14 })
    const tickCount = (seg.match(/◼/g) ?? []).length
    expect(tickCount).toBe(10)
    expect(seg).toContain("⋯")
    expect(seg).toContain("+4")
  })

  it("caps ◻ pending ticks at 10 with overflow indicator", () => {
    const seg = formatTaskCountSegment({ total: 13, incomplete: 13, pending: 12, inProgress: 1 })
    const tickCount = (seg.match(/◻/g) ?? []).length
    expect(tickCount).toBe(10)
    expect(seg).toContain("⋯")
    expect(seg).toContain("+2")
  })

  it("builds counts from task array", () => {
    const tasks = [
      { status: "in_progress" },
      { status: "pending" },
      { status: "pending" },
      { status: "completed" },
    ]
    const counts = buildTaskCountsFromTasks(tasks)
    expect(counts).toEqual({ total: 4, incomplete: 3, pending: 2, inProgress: 1 })
  })
})

describe("formatGitHubCiSegment", () => {
  it("returns an empty segment when no CI state is available", () => {
    expect(formatGitHubCiSegment("none", "")).toBe("")
  })

  it("renders a passing CI badge", () => {
    expect(formatGitHubCiSegment("success", "passing")).toContain("passing")
  })

  it("renders CI success as a bold green heavy tick", () => {
    expect(formatGitHubCiSegment("success", "passing")).toStartWith("\x1b[1m\x1b[92m✔ passing")
  })

  it("keeps failure red with a cross", () => {
    expect(formatGitHubCiSegment("failure", "failed")).toStartWith("\x1b[91m✗ failed")
  })
})

describe("formatActiveSkillsSegment", () => {
  it("dims skills beyond the three that still satisfy gates", () => {
    const active = "\x1b[95m"
    const dim = "\x1b[2m"
    const seg = formatActiveSkillsSegment(["push", "commit", "qa", "test"])
    for (const name of ["push", "commit", "qa"]) expect(seg).toContain(`${active}/${name}`)
    expect(seg).toContain(`${dim}/test`)
  })

  it("returns empty string when skills are null, undefined or empty", () => {
    expect(formatActiveSkillsSegment(null)).toBe("")
    expect(formatActiveSkillsSegment(undefined)).toBe("")
    expect(formatActiveSkillsSegment([])).toBe("")
  })

  it("renders skills with leading slash and ANSI color formatting", () => {
    const seg = formatActiveSkillsSegment(["commit", "fix-tests"])
    expect(seg).toContain("/commit")
    expect(seg).toContain("/fix-tests")
  })

  it("deduplicates redundant skills", () => {
    const seg = formatActiveSkillsSegment(["commit", "commit", "compact-memory", "compact-memory"])
    const occurrencesOfCommit = (seg.match(/\/commit/g) || []).length
    const occurrencesOfCompact = (seg.match(/\/compact-memory/g) || []).length
    expect(occurrencesOfCommit).toBe(1)
    expect(occurrencesOfCompact).toBe(1)
  })

  it("lists a plugin skill once, without its prefix", () => {
    const seg = formatActiveSkillsSegment([
      "plugg-core:plugg-platform",
      "plugg-reporting:plain-language-reporting",
      "plugg-platform",
      "plain-language-reporting",
    ])
    expect(Bun.stripANSI(seg)).toBe("/plugg-platform /plain-language-reporting")
  })

  it("keeps plugin prefixes when two plugins share a skill name", () => {
    const seg = formatActiveSkillsSegment(["alpha:deploy", "beta:deploy", "deploy", "commit"])
    expect(Bun.stripANSI(seg)).toBe("/alpha:deploy /beta:deploy /commit")
  })

  it("caps to 6 distinct skills and appends ⋯+N overflow indicator", () => {
    const skills = ["one", "two", "three", "four", "five", "six", "seven", "eight"]
    const seg = formatActiveSkillsSegment(skills)
    const slashCount = (seg.match(/\//g) ?? []).length
    expect(slashCount).toBe(6)
    expect(seg).toContain("/one")
    expect(seg).toContain("/six")
    expect(seg).not.toContain("/seven")
    expect(seg).not.toContain("/eight")
    expect(seg).toContain("⋯")
    expect(seg).toContain("+2")
  })
})

describe("active skills rendering", () => {
  const baseSnapshotForSkills = {
    shortCwd: "swiz",
    gitInfo: "✦ main",
    gitBranch: "main",
    activeSegments: [],
    ciState: "none" as const,
    ciLabel: "",
    issueCount: 2,
    prCount: 1,
    fetchStatus: "ok" as const,
    reviewDecision: "",
    commentCount: 0,
    projectState: "developing" as const,
    settingsParts: [],
  }

  it("renders active skills when specified in snap and segment is active", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: {
        ...baseSnapshotForSkills,
        activeSegments: ["skills"],
        activeSkills: ["commit", "fix-tests"],
      },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).toContain("/commit")
    expect(out).toContain("/fix-tests")
  })

  it("shows owning plugins once, ahead of the short skill names", () => {
    const render = (activeSegments: string[]) =>
      Bun.stripANSI(
        renderStatusLineFromSnapshot({
          input: { model: { display_name: "claude-haiku" } },
          snapshot: {
            ...baseSnapshotForSkills,
            activeSegments,
            activeSkills: [
              "plugg-core:plugg-platform",
              "plugg-platform",
              "plugg-core:other",
              "commit",
            ],
          },
          ctxPct: 0,
          ctxTokens: 0,
          ctxStats: null,
          timeOffset: 0,
        })
      )
    expect(render(["plugins", "skills"])).toContain(
      "plugins plugg-core │ skills /plugg-platform /other /commit"
    )
    expect(render(["skills"])).not.toContain("plugins")
  })

  it("omits the plugins segment when no active skill belongs to a plugin", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: { ...baseSnapshotForSkills, activeSkills: ["commit"] },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).toContain("/commit")
    expect(out).not.toContain("plugins")
  })

  it("suppresses skills when segment is disabled", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: {
        ...baseSnapshotForSkills,
        activeSegments: ["tasks"],
        activeSkills: ["commit", "fix-tests"],
      },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).not.toContain("/commit")
    expect(out).not.toContain("/fix-tests")
  })
})

describe("issueSyncStale warning in backlog segment", () => {
  const baseSnap = {
    shortCwd: "swiz",
    gitInfo: "✦ main",
    gitBranch: "main",
    activeSegments: [] as string[],
    ciState: "none" as const,
    ciLabel: "",
    issueCount: 3,
    prCount: 1,
    fetchStatus: "ok" as const,
    reviewDecision: "",
    commentCount: 0,
    projectState: null,
    settingsParts: [],
  }

  it("shows sync warning in backlog when issueSyncStale is true", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: { ...baseSnap, issueSyncStale: true },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).toContain("⚠ sync")
  })

  it("omits sync warning when issueSyncStale is false", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: { ...baseSnap, issueSyncStale: false },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).not.toContain("⚠ sync")
  })

  it("omits sync warning when issueSyncStale is null (non-daemon path)", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: { ...baseSnap, issueSyncStale: null },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).not.toContain("⚠ sync")
  })

  it("shows sync warning even when issue/PR counts are zero", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: { ...baseSnap, issueCount: 0, prCount: 0, issueSyncStale: true },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).toContain("⚠ sync")
  })
})

describe("formatExecStatsSegment", () => {
  function stripAnsi(text: string): string {
    const esc = String.fromCharCode(27)
    return text.replace(new RegExp(`${esc}\\[[0-9;]*m`, "g"), "")
  }

  const fastTest = {
    totalTimeMs: 2400,
    count: 2,
    averageMs: 900_000,
    typicalMs: 1200,
    sampleCount: 2,
    assessment: "negligible" as const,
  }
  const slowLint = {
    totalTimeMs: 24000,
    count: 2,
    averageMs: 900_000,
    typicalMs: 12000,
    sampleCount: 2,
    assessment: "significant" as const,
  }

  it("returns empty string for null/undefined stats", () => {
    expect(formatExecStatsSegment(null)).toBe("")
    expect(formatExecStatsSegment(undefined)).toBe("")
  })

  it("returns empty string when all check stats are null", () => {
    expect(formatExecStatsSegment({ test: null, lint: null, typecheck: null })).toBe("")
  })

  it("hides checks that have no reliable runs yet", () => {
    const unreliable = { ...slowLint, typicalMs: null, sampleCount: 0 }
    expect(formatExecStatsSegment({ test: null, lint: unreliable, typecheck: null })).toBe("")
  })

  it("renders the typical test time with run count", () => {
    const out = stripAnsi(formatExecStatsSegment({ test: fastTest, lint: null, typecheck: null }))
    expect(out).toBe("⏱ test 1.2s×2")
  })

  it("renders both test and lint averages", () => {
    const out = stripAnsi(
      formatExecStatsSegment({ test: fastTest, lint: slowLint, typecheck: null })
    )
    expect(out).toBe("⏱ test 1.2s×2 lint 12s×2")
  })

  it("renders lint-only stats", () => {
    const out = stripAnsi(formatExecStatsSegment({ test: null, lint: slowLint, typecheck: null }))
    expect(out).toBe("⏱ lint 12s×2")
  })

  it("renders typecheck-only stats with run count", () => {
    const out = stripAnsi(formatExecStatsSegment({ test: null, lint: null, typecheck: fastTest }))
    expect(out).toBe("⏱ typecheck 1.2s×2")
  })

  it("renders typecheck alongside existing test and lint stats", () => {
    const out = stripAnsi(
      formatExecStatsSegment({ test: fastTest, lint: slowLint, typecheck: fastTest })
    )
    expect(out).toBe("⏱ test 1.2s×2 lint 12s×2 typecheck 1.2s×2")
  })
})

describe("formatQueuedSteersSegment", () => {
  function stripAnsi(text: string): string {
    const esc = String.fromCharCode(27)
    return text.replace(new RegExp(`${esc}\\[[0-9;]*m`, "g"), "")
  }

  it("returns empty string when nothing is queued", () => {
    expect(formatQueuedSteersSegment(null)).toBe("")
    expect(formatQueuedSteersSegment(undefined)).toBe("")
    expect(formatQueuedSteersSegment({ total: 0, byTrigger: {} })).toBe("")
  })

  it("renders total with a per-trigger breakdown", () => {
    const out = stripAnsi(
      formatQueuedSteersSegment({
        total: 3,
        byTrigger: { next_turn: 2, after_commit: 1 },
      })
    )
    expect(out).toBe("⤳ 3 (2 next_turn, 1 after_commit)")
  })

  it("renders a single queued steer", () => {
    const out = stripAnsi(formatQueuedSteersSegment({ total: 1, byTrigger: { next_turn: 1 } }))
    expect(out).toBe("⤳ 1 (1 next_turn)")
  })
})

describe("renderStatusLineFromSnapshot checks segment", () => {
  const baseSnap = {
    shortCwd: "swiz",
    gitInfo: "✦ main",
    gitBranch: "main",
    activeSegments: [],
    ciState: "none" as const,
    ciLabel: "",
    issueCount: 0,
    prCount: 0,
    fetchStatus: "ok" as const,
    reviewDecision: "",
    commentCount: 0,
    projectState: null,
    settingsParts: [],
  }
  const execStats = {
    test: {
      totalTimeMs: 4800,
      count: 4,
      averageMs: 1200,
      typicalMs: 1200,
      sampleCount: 4,
      assessment: "negligible" as const,
    },
    lint: {
      totalTimeMs: 1600,
      count: 2,
      averageMs: 800,
      typicalMs: 800,
      sampleCount: 2,
      assessment: "negligible" as const,
    },
    typecheck: {
      totalTimeMs: 6000,
      count: 3,
      averageMs: 2000,
      typicalMs: 2000,
      sampleCount: 3,
      assessment: "negligible" as const,
    },
  }

  it("renders exec stats from the snapshot in line 3", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: { ...baseSnap, execStats },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).toContain("checks")
    expect(out).toContain("⏱")
    expect(out).toContain("1.2s")
    expect(out).toContain("0.8s")
    expect(out).toContain("typecheck")
    expect(out).toContain("2.0s")
  })

  it("omits the checks segment when no exec stats recorded", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: { ...baseSnap, execStats: null },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).not.toContain("⏱")
  })

  it("respects segment gating — hidden when checks not in activeSegments", () => {
    const out = renderStatusLineFromSnapshot({
      input: { model: { display_name: "claude-haiku" } },
      snapshot: { ...baseSnap, activeSegments: ["model"], execStats },
      ctxPct: 0,
      ctxTokens: 0,
      ctxStats: null,
      timeOffset: 0,
    })
    expect(out).not.toContain("⏱")
  })
})

// The MCP task tools key the store by projectKeyFromCwd(cwd) while the native tools key it by
// session id. A status line that reads only the session directory renders no task segment for an
// MCP-driven session, and derives a clean wanted level from those absent counts.
describe("computeWarmStatusLineSnapshot task stores", () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  async function setup(): Promise<{ home: string; cwd: string; restore: () => void }> {
    const home = mkdtempSync(join(tmpdir(), "swiz-status-tasks-home-"))
    const cwd = mkdtempSync(join(tmpdir(), "swiz-status-tasks-cwd-"))
    tempDirs.push(home, cwd)
    await acquireEnvLock()
    const previous = process.env.HOME
    process.env.HOME = home
    return {
      home,
      cwd,
      restore: () => {
        if (previous === undefined) delete process.env.HOME
        else process.env.HOME = previous
        releaseEnvLockFn()
      },
    }
  }

  async function writeStoreTask(
    tasksDir: string,
    storeKey: string,
    id: string,
    status: string
  ): Promise<void> {
    const dir = join(tasksDir, storeKey)
    await mkdir(dir, { recursive: true })
    await Bun.write(
      join(dir, `${id}.json`),
      JSON.stringify({
        id,
        subject: `subject ${id}`,
        description: `description ${id}`,
        status,
        blocks: [],
        blockedBy: [],
      })
    )
  }

  it("counts session-store tasks (control)", async () => {
    const { cwd, restore } = await setup()
    const sessionId = "00000000-0000-0000-0000-0000000000cc"
    await writeStoreTask(
      findTaskStoreForSession(sessionId).tasksDir,
      sessionId,
      "cccc-1",
      "in_progress"
    )

    try {
      // Without this control the union cases below could pass for the wrong reason.
      const snapshot = await computeWarmStatusLineSnapshot(cwd, sessionId)
      expect(snapshot.taskCounts).toMatchObject({ total: 1, inProgress: 1 })
    } finally {
      restore()
    }
  })

  it("counts project-keyed MCP tasks alongside session tasks", async () => {
    const { cwd, restore } = await setup()
    const sessionId = "00000000-0000-0000-0000-0000000000dd"
    const tasksDir = findTaskStoreForSession(sessionId).tasksDir
    await writeStoreTask(tasksDir, sessionId, "dddd-1", "in_progress")
    await writeStoreTask(tasksDir, projectKeyFromCwd(cwd), "349d-1", "pending")

    try {
      const snapshot = await computeWarmStatusLineSnapshot(cwd, sessionId)
      expect(snapshot.taskCounts).toMatchObject({
        total: 2,
        incomplete: 2,
        pending: 1,
        inProgress: 1,
      })
    } finally {
      restore()
    }
  })

  it("counts project-keyed tasks when the session store is empty", async () => {
    const { cwd, restore } = await setup()
    const sessionId = "00000000-0000-0000-0000-0000000000ee"
    await writeStoreTask(
      findTaskStoreForSession(sessionId).tasksDir,
      projectKeyFromCwd(cwd),
      "349d-2",
      "pending"
    )

    try {
      const snapshot = await computeWarmStatusLineSnapshot(cwd, sessionId)
      expect(snapshot.taskCounts).toMatchObject({ total: 1, pending: 1 })
    } finally {
      restore()
    }
  })
})
