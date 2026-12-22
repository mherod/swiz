/**
 * Shared reader for per-project test/lint/typecheck execution timing stats.
 *
 * Shell-tool hooks and stop-hook subprocesses share the recorder in
 * execution-timing.ts. Legacy totals remain readable alongside recent samples.
 */

import { join } from "node:path"
import { z } from "zod"

export type ExecutionStatsKind = "test" | "lint" | "typecheck"

const executionRunSchema = z.object({
  durationMs: z.number().nonnegative(),
  source: z.enum(["shell-tool", "stop-hook"]),
  outcome: z.enum(["passed", "failed", "timeout", "unavailable", "unknown"]),
  recordedAt: z.number().nonnegative(),
  /** Start and finish belong to the same tool call. Absent on older, unverifiable shell samples. */
  matchedCall: z.boolean().optional(),
})

const executionStatsDataSchema = z.object({
  totalTimeMs: z.number().nonnegative(),
  count: z.number().int().nonnegative(),
  recentRuns: z.array(executionRunSchema).catch([]).default([]),
})

export type ExecutionRun = z.infer<typeof executionRunSchema>
export type ExecutionStatsData = z.infer<typeof executionStatsDataSchema>

export interface ExecutionStatsSummary {
  totalTimeMs: number
  count: number
  /** Lifetime mean. Includes older shell samples that could span unrelated commands. */
  averageMs: number
  /** Median of recent reliable runs, or null when none are recorded yet. */
  typicalMs: number | null
  /** Number of reliable runs behind typicalMs. */
  sampleCount: number
  assessment: "negligible" | "significant"
}

/** Typical runtimes at or above this are flagged as "significant". */
export const EXECUTION_STATS_SIGNIFICANT_MS = 5000

export function getExecutionStatsPath(projectRoot: string, kind: ExecutionStatsKind): string {
  return join(projectRoot, ".swiz", `${kind}-execution-stats.json`)
}

export async function readExecutionStatsData(
  projectRoot: string,
  kind: ExecutionStatsKind
): Promise<ExecutionStatsData | null> {
  try {
    const raw = await Bun.file(getExecutionStatsPath(projectRoot, kind)).json()
    const parsed = executionStatsDataSchema.safeParse(raw)
    if (parsed.success) return parsed.data
  } catch {}
  return null
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

export function summarizeExecutionStats(
  data: ExecutionStatsData | null
): ExecutionStatsSummary | null {
  if (!data || data.count === 0) return null
  const averageMs = data.totalTimeMs / data.count
  const reliable = data.recentRuns.filter((run) => run.source === "stop-hook" || run.matchedCall)
  const typicalMs = median(reliable.map((run) => run.durationMs))
  return {
    totalTimeMs: data.totalTimeMs,
    count: data.count,
    averageMs,
    typicalMs,
    sampleCount: reliable.length,
    assessment:
      (typicalMs ?? averageMs) < EXECUTION_STATS_SIGNIFICANT_MS ? "negligible" : "significant",
  }
}

export async function readExecutionStats(
  projectRoot: string,
  kind: ExecutionStatsKind
): Promise<ExecutionStatsSummary | null> {
  return summarizeExecutionStats(await readExecutionStatsData(projectRoot, kind))
}

export interface ProjectExecutionStats {
  test: ExecutionStatsSummary | null
  lint: ExecutionStatsSummary | null
  typecheck: ExecutionStatsSummary | null
}

/** Read test, lint and typecheck execution stats for a project root. */
export async function readProjectExecutionStats(
  projectRoot: string
): Promise<ProjectExecutionStats | null> {
  const [test, lint, typecheck] = await Promise.all([
    readExecutionStats(projectRoot, "test"),
    readExecutionStats(projectRoot, "lint"),
    readExecutionStats(projectRoot, "typecheck"),
  ])
  if (!test && !lint && !typecheck) return null
  return { test, lint, typecheck }
}
