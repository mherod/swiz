import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type ExecutionStatsKind,
  getExecutionStatsPath,
  readExecutionStats,
  readProjectExecutionStats,
} from "./execution-stats.ts"

function makeTempProject(): string {
  return mkdtempSync(join(tmpdir(), "swiz-exec-stats-test-"))
}

async function writeStats(dir: string, kind: ExecutionStatsKind, content: unknown): Promise<void> {
  mkdirSync(join(dir, ".swiz"), { recursive: true })
  await Bun.write(getExecutionStatsPath(dir, kind), JSON.stringify(content))
}

describe("readExecutionStats", () => {
  it("returns null when no stats file exists", async () => {
    const dir = makeTempProject()
    expect(await readExecutionStats(dir, "test")).toBeNull()
  })

  it("returns null for corrupt JSON", async () => {
    const dir = makeTempProject()
    mkdirSync(join(dir, ".swiz"), { recursive: true })
    await Bun.write(getExecutionStatsPath(dir, "test"), "not-json")
    expect(await readExecutionStats(dir, "test")).toBeNull()
  })

  it("returns null for invalid schema or zero count", async () => {
    const dir = makeTempProject()
    await writeStats(dir, "test", { totalTimeMs: 100 })
    expect(await readExecutionStats(dir, "test")).toBeNull()
    await writeStats(dir, "test", { totalTimeMs: 100, count: 0 })
    expect(await readExecutionStats(dir, "test")).toBeNull()
  })

  it("computes average and negligible assessment under 5s", async () => {
    const dir = makeTempProject()
    await writeStats(dir, "test", { totalTimeMs: 2400, count: 2 })
    expect(await readExecutionStats(dir, "test")).toEqual({
      totalTimeMs: 2400,
      count: 2,
      averageMs: 1200,
      typicalMs: null,
      sampleCount: 0,
      assessment: "negligible",
    })
  })

  it("reports the median of reliable runs, ignoring unmatched shell samples", async () => {
    const dir = makeTempProject()
    const run = (durationMs: number, extra: object) => ({
      durationMs,
      source: "shell-tool",
      outcome: "unknown",
      recordedAt: 1,
      ...extra,
    })
    await writeStats(dir, "test", {
      totalTimeMs: 33_831_000,
      count: 5,
      recentRuns: [
        run(33_824_000, {}),
        run(1000, { matchedCall: true }),
        run(2000, { source: "stop-hook" }),
        run(4000, { matchedCall: true }),
      ],
    })
    expect(await readExecutionStats(dir, "test")).toMatchObject({
      typicalMs: 2000,
      sampleCount: 3,
      assessment: "negligible",
    })
  })

  it("flags significant assessment at or above 5s average", async () => {
    const dir = makeTempProject()
    await writeStats(dir, "lint", { totalTimeMs: 10000, count: 2 })
    const stats = await readExecutionStats(dir, "lint")
    expect(stats?.averageMs).toBe(5000)
    expect(stats?.assessment).toBe("significant")
  })
})

describe("readProjectExecutionStats", () => {
  it("returns null when neither stats file exists", async () => {
    const dir = makeTempProject()
    expect(await readProjectExecutionStats(dir)).toBeNull()
  })

  it("returns both kinds when present", async () => {
    const dir = makeTempProject()
    await writeStats(dir, "test", { totalTimeMs: 2400, count: 2 })
    await writeStats(dir, "lint", { totalTimeMs: 800, count: 1 })
    const stats = await readProjectExecutionStats(dir)
    expect(stats?.test?.averageMs).toBe(1200)
    expect(stats?.lint?.averageMs).toBe(800)
  })

  it("returns partial stats when only one kind recorded", async () => {
    const dir = makeTempProject()
    await writeStats(dir, "lint", { totalTimeMs: 800, count: 1 })
    const stats = await readProjectExecutionStats(dir)
    expect(stats?.test).toBeNull()
    expect(stats?.lint?.count).toBe(1)
    expect(stats?.typecheck).toBeNull()
  })

  it("returns typecheck stats when no lint or test data exists", async () => {
    const dir = makeTempProject()
    await writeStats(dir, "typecheck", { totalTimeMs: 1000, count: 2 })
    const stats = await readProjectExecutionStats(dir)
    expect(stats?.test).toBeNull()
    expect(stats?.lint).toBeNull()
    expect(stats?.typecheck?.averageMs).toBe(500)
  })
})
