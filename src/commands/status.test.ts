import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { runStatus as runStatusCommand } from "./status.ts"

const SWIZ_ENTRY = join(import.meta.dir, "../../index.ts")

/** Run `bun run index.ts status` with a controlled environment and return stdout. */
async function runStatus(envOverrides: Record<string, string | undefined>): Promise<string> {
  // Start from a clean base stripped of all agent detection vars so tests don't
  // bleed into each other when running inside a real agent (e.g. CLAUDECODE=1).
  const base: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) base[k] = v
  }
  // Strip all known agent env vars so the detection state is deterministic
  for (const key of [
    "CLAUDECODE",
    "GEMINI_CLI",
    "GEMINI_PROJECT_DIR",
    "CODEX_MANAGED_BY_NPM",
    "CODEX_THREAD_ID",
  ]) {
    delete base[key]
  }
  // Apply caller-supplied overrides (undefined = delete)
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) {
      delete base[k]
    } else {
      base[k] = v
    }
  }

  const proc = Bun.spawn(["bun", "run", SWIZ_ENTRY, "status", "--no-health"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...base, SWIZ_DIRECT: "1", SWIZ_STATUS_SKIP_CI: "1" },
  })
  const [output] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited
  return output
}

describe("swiz status — agent environment detection", () => {
  it("shows 'Running inside: Claude Code' when CLAUDECODE=1", async () => {
    const out = await runStatus({ CLAUDECODE: "1" })
    expect(out).toContain("Running inside:")
    expect(out).toContain("Claude Code")
  })

  it("shows 'Running inside: Gemini CLI' when GEMINI_CLI=1", async () => {
    const out = await runStatus({ GEMINI_CLI: "1" })
    expect(out).toContain("Running inside:")
    expect(out).toContain("Gemini CLI")
  })

  it("shows 'Running inside: Gemini CLI' when GEMINI_PROJECT_DIR is set", async () => {
    const out = await runStatus({ GEMINI_PROJECT_DIR: "/tmp/proj" })
    expect(out).toContain("Running inside:")
    expect(out).toContain("Gemini CLI")
  })

  it("shows 'Running inside: Codex CLI' when CODEX_MANAGED_BY_NPM=1", async () => {
    const out = await runStatus({ CODEX_MANAGED_BY_NPM: "1" })
    expect(out).toContain("Running inside:")
    expect(out).toContain("Codex CLI")
  })

  it("shows 'Running inside: Codex CLI' when CODEX_THREAD_ID is set", async () => {
    const out = await runStatus({ CODEX_THREAD_ID: "019ca65a-aa4f-7981-9d70-fed49c3c0621" })
    expect(out).toContain("Running inside:")
    expect(out).toContain("Codex CLI")
  })

  it("omits 'Running inside' line when no agent vars are set", async () => {
    const out = await runStatus({})
    expect(out).not.toContain("Running inside:")
  })

  it("Claude takes priority over Gemini when both vars are set", async () => {
    const out = await runStatus({ CLAUDECODE: "1", GEMINI_CLI: "1" })
    // The "Running inside:" line must name Claude Code, not Gemini CLI
    const runningInsideLine = out.split("\n").find((l) => l.includes("Running inside:")) ?? ""
    expect(runningInsideLine).toContain("Claude Code")
    expect(runningInsideLine).not.toContain("Gemini CLI")
  })

  it("outputs 'swiz status' header regardless of agent", async () => {
    for (const env of [{ CLAUDECODE: "1" }, { GEMINI_CLI: "1" }, {}]) {
      const out = await runStatus(env)
      expect(out).toContain("swiz status")
    }
  }, 15_000)
})

describe("swiz status — check execution stats rendering", () => {
  async function runStatusInProcess(cwd: string, args: string[] = []): Promise<string> {
    // Capture output via an injected writer rather than a process-global
    // console.log spy. A shared spy with mockRestore() bleeds across
    // concurrently-running tests — a sibling's restore clobbers this test's
    // spy mid-run, so output escapes to real stdout and the capture is empty
    // (#680). Passing cwd explicitly likewise avoids process.cwd monkeypatching.
    const lines: string[] = []
    await runStatusCommand(args, cwd, (line = "") => {
      lines.push(line)
    })
    const output = lines.join("\n")
    const ansiRegex = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`, "g")
    return output.replace(ansiRegex, "")
  }

  // Each test owns a local temp dir. A shared module-scoped `let tempDir`
  // populated by beforeEach bleeds under `bun test --concurrent`: a sibling
  // test's beforeEach reassigns the variable mid-run, so this test reads a
  // directory without its stats files and renders "no runs recorded" (#680).
  async function withTempDir(fn: (tempDir: string) => Promise<void>): Promise<void> {
    const tempDir = await mkdtemp(join(tmpdir(), "swiz-status-test-"))
    try {
      await fn(tempDir)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  }

  function reliableStats(durationMs: number, count: number): string {
    const run = {
      durationMs,
      source: "shell-tool",
      outcome: "passed",
      recordedAt: 1,
      matchedCall: true,
    }
    return JSON.stringify({
      totalTimeMs: durationMs * count,
      count,
      recentRuns: Array.from({ length: count }, () => run),
    })
  }

  it("does not present unverifiable older runs as a typical time", async () => {
    await withTempDir(async (tempDir) => {
      await Bun.write(
        join(tempDir, ".swiz", "test-execution-stats.json"),
        JSON.stringify({ totalTimeMs: 33_824_000, count: 1 })
      )
      const out = await runStatusInProcess(tempDir)
      expect(out).toContain("Typical Test:  no reliable runs recorded")
    })
  })

  it("outputs 'no reliable runs recorded' when no stats files exist", async () => {
    await withTempDir(async (tempDir) => {
      const out = await runStatusInProcess(tempDir)
      expect(out).toContain("Typical Test:  no reliable runs recorded")
      expect(out).toContain("Typical Lint:  no reliable runs recorded")
      expect(out).not.toContain("Typical Typecheck:")
    })
  })

  it("renders stats when they exist (negligible test, significant lint)", async () => {
    await withTempDir(async (tempDir) => {
      await mkdir(join(tempDir, ".swiz"), { recursive: true })

      // Test stats: 2 reliable runs (median 2.00s < 5s -> negligible)
      await Bun.write(join(tempDir, ".swiz", "test-execution-stats.json"), reliableStats(2000, 2))

      // Lint stats: 3 reliable runs (median 6.00s >= 5s -> significant)
      await Bun.write(join(tempDir, ".swiz", "lint-execution-stats.json"), reliableStats(6000, 3))

      const out = await runStatusInProcess(tempDir)
      expect(out).toContain("Typical Test:  2.00s (median of 2 recent runs) [negligible]")
      expect(out).toContain("Typical Lint:  6.00s (median of 3 recent runs) [significant]")
    })
  })

  it("renders stats when they exist (significant test, negligible lint)", async () => {
    await withTempDir(async (tempDir) => {
      await mkdir(join(tempDir, ".swiz"), { recursive: true })

      // Test stats: 1 reliable run (median 6.00s >= 5s -> significant)
      await Bun.write(join(tempDir, ".swiz", "test-execution-stats.json"), reliableStats(6000, 1))

      // Lint stats: 3 reliable runs (median 1.00s < 5s -> negligible)
      await Bun.write(join(tempDir, ".swiz", "lint-execution-stats.json"), reliableStats(1000, 3))

      const out = await runStatusInProcess(tempDir)
      expect(out).toContain("Typical Test:  6.00s (median of 1 recent run) [significant]")
      expect(out).toContain("Typical Lint:  1.00s (median of 3 recent runs) [negligible]")
    })
  })

  it("renders typecheck timings without requiring test or lint runs", async () => {
    await withTempDir(async (tempDir) => {
      await Bun.write(
        join(tempDir, ".swiz", "typecheck-execution-stats.json"),
        reliableStats(5000, 3)
      )

      const out = await runStatusInProcess(tempDir)
      expect(out).toContain("Typical Typecheck:  5.00s (median of 3 recent runs) [significant]")
      expect(out).toContain("Typical Test:  no reliable runs recorded")
      expect(out).toContain("Typical Lint:  no reliable runs recorded")
    })
  })

  it("outputs JSON with correct stats structure when --json is passed", async () => {
    await withTempDir(async (tempDir) => {
      await mkdir(join(tempDir, ".swiz"), { recursive: true })

      await Bun.write(
        join(tempDir, ".swiz", "test-execution-stats.json"),
        JSON.stringify({ totalTimeMs: 4000, count: 2 })
      )

      await Bun.write(
        join(tempDir, ".swiz", "lint-execution-stats.json"),
        JSON.stringify({ totalTimeMs: 18000, count: 3 })
      )

      await Bun.write(
        join(tempDir, ".swiz", "typecheck-execution-stats.json"),
        JSON.stringify({ totalTimeMs: 3000, count: 2 })
      )

      const out = await runStatusInProcess(tempDir, ["--json"])
      const parsed = JSON.parse(out)

      expect(parsed.testStats).toEqual({
        totalTimeMs: 4000,
        count: 2,
        averageMs: 2000,
        typicalMs: null,
        sampleCount: 0,
        assessment: "negligible",
      })
      expect(parsed.lintStats).toEqual({
        totalTimeMs: 18000,
        count: 3,
        averageMs: 6000,
        typicalMs: null,
        sampleCount: 0,
        assessment: "significant",
      })
      expect(parsed.typecheckStats).toEqual({
        totalTimeMs: 3000,
        count: 2,
        averageMs: 1500,
        typicalMs: null,
        sampleCount: 0,
        assessment: "negligible",
      })
    })
  })
})
