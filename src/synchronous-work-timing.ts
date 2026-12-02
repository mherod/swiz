/** Bounded metadata for attributing stalls, never arguments, results or file contents. */
export type SynchronousWork =
  | "edit observation storage"
  | "edit snapshot serialization"
  | "transcript usage scan"
  | "snapshot hash chunk"

interface OperationTotals {
  operation: SynchronousWork
  calls: number
  totalMs: number
  maxMs: number
  units: number
}

interface SlowOperation {
  operation: SynchronousWork
  startedAt: string
  durationMs: number
  units: number
}

export interface SynchronousWorkSnapshot {
  thresholdMs: number
  operations: OperationTotals[]
  slow: SlowOperation[]
}

const SLOW_MS = 50
const MAX_SLOW_SPANS = 32
const round = (value: number): number => Math.round(value * 10) / 10

/** Elapsed synchronous time includes OS descheduling; compare with an external heartbeat. */
export class SynchronousWorkRecorder {
  private readonly totals = new Map<SynchronousWork, OperationTotals>()
  private readonly slow: SlowOperation[] = []

  constructor(private readonly clock = { now: () => performance.now(), wall: () => Date.now() }) {}

  measure<T>(operation: SynchronousWork, action: () => T, units = 0): T {
    const started = this.clock.now()
    const startedAt = this.clock.wall()
    try {
      return action()
    } finally {
      const duration = Math.max(0, this.clock.now() - started)
      const totals = this.totals.get(operation) ?? {
        operation,
        calls: 0,
        totalMs: 0,
        maxMs: 0,
        units: 0,
      }
      totals.calls++
      totals.totalMs += duration
      totals.maxMs = Math.max(totals.maxMs, duration)
      totals.units += units
      this.totals.set(operation, totals)
      if (duration >= SLOW_MS) {
        this.slow.push({
          operation,
          startedAt: new Date(startedAt).toISOString(),
          durationMs: round(duration),
          units,
        })
        if (this.slow.length > MAX_SLOW_SPANS) this.slow.shift()
      }
    }
  }

  snapshot(): SynchronousWorkSnapshot {
    return {
      thresholdMs: SLOW_MS,
      operations: [...this.totals.values()].map((entry) => ({
        ...entry,
        totalMs: round(entry.totalMs),
        maxMs: round(entry.maxMs),
      })),
      slow: this.slow.map((entry) => ({ ...entry })),
    }
  }
}

const recorder = new SynchronousWorkRecorder()

/** Only synchronous callbacks: asynchronous waits must remain outside the measured span. */
export function measureSynchronousWork<T>(
  operation: SynchronousWork,
  action: () => T,
  units = 0
): T {
  return recorder.measure(operation, action, units)
}

export function getSynchronousWorkTimings(): SynchronousWorkSnapshot {
  return recorder.snapshot()
}
