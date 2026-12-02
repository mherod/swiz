import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { SessionEditObservationStore } from "./session-edit-observations.ts"
import { getSynchronousWorkTimings, SynchronousWorkRecorder } from "./synchronous-work-timing.ts"
import { collectCurrentSessionUsageEvents } from "./transcript-summary.ts"

function fixture() {
  let now = 0
  const recorder = new SynchronousWorkRecorder({
    now: () => now,
    wall: () => Date.UTC(2026, 11, 2) + now,
  })
  return { recorder, advance: (ms: number) => (now += ms) }
}

describe("synchronous work attribution", () => {
  test("attributes real database attempts without exposing snapshots", async () => {
    const db = new Database(":memory:")
    try {
      const store = new SessionEditObservationStore(db)
      const before =
        getSynchronousWorkTimings().operations.find(
          (entry) => entry.operation === "edit observation storage"
        )?.calls ?? 0
      expect(await store.retryBusy(() => store.begin("project", "session", "call"))).toBe(true)
      await store.saveWithRetry("project", "session", "call", {
        "private-file.ts": "private-digest",
      })
      expect(store.get("project", "session", "call")?.snapshot).toContain("private-digest")
      const timings = getSynchronousWorkTimings()
      expect(
        timings.operations.find((entry) => entry.operation === "edit observation storage")?.calls
      ).toBe(before + 2)
      expect(
        timings.operations.some((entry) => entry.operation === "edit snapshot serialization")
      ).toBe(true)
      expect(JSON.stringify(timings)).not.toContain("private-")
    } finally {
      db.close()
    }
  })

  test("counts real transcript scans while leaving skill and file results intact", () => {
    const lines = [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", name: "Read", input: { file_path: "private-source.ts" } }],
        },
      }),
    ]
    const before =
      getSynchronousWorkTimings().operations.find(
        (entry) => entry.operation === "transcript usage scan"
      )?.calls ?? 0
    expect(collectCurrentSessionUsageEvents(lines)).toContainEqual({
      kind: "read-file",
      value: "private-source.ts",
      turnIndex: 0,
      timestamp: null,
      source: "agent",
    })
    const timings = getSynchronousWorkTimings()
    expect(
      timings.operations.find((entry) => entry.operation === "transcript usage scan")?.calls
    ).toBe(before + 1)
    expect(JSON.stringify(timings)).not.toContain("private-source")
  })

  test("records slow throwing work without replacing the original exception", () => {
    const { recorder, advance } = fixture()
    const failure = new Error("private operation details")
    let caught: unknown
    try {
      recorder.measure("edit observation storage", () => {
        advance(75)
        throw failure
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(failure)
    expect(recorder.snapshot().slow).toEqual([
      {
        operation: "edit observation storage",
        startedAt: "2026-12-02T00:00:00.000Z",
        durationMs: 75,
        units: 0,
      },
    ])
    expect(JSON.stringify(recorder.snapshot())).not.toContain(failure.message)
  })

  test("excludes time between calls while counting fast work and preserving return identity", () => {
    const { recorder, advance } = fixture()
    const value = { privateContent: "never retain this result" }
    expect(
      recorder.measure(
        "snapshot hash chunk",
        () => {
          advance(10)
          return value
        },
        1024
      )
    ).toBe(value)
    advance(5000)
    recorder.measure("snapshot hash chunk", () => advance(49), 2048)
    expect(recorder.snapshot()).toEqual({
      thresholdMs: 50,
      operations: [
        { operation: "snapshot hash chunk", calls: 2, totalMs: 59, maxMs: 49, units: 3072 },
      ],
      slow: [],
    })
    expect(JSON.stringify(recorder.snapshot())).not.toContain(value.privateContent)
  })

  test("bounds retained spans and returns detached snapshots", () => {
    const { recorder, advance } = fixture()
    for (let index = 0; index < 40; index++) {
      recorder.measure("transcript usage scan", () => advance(50), index)
    }
    const snapshot = recorder.snapshot()
    expect(snapshot.slow).toHaveLength(32)
    expect(snapshot.slow[0]?.units).toBe(8)
    expect(snapshot.operations[0]?.calls).toBe(40)
    snapshot.slow[0]!.units = -1
    snapshot.operations[0]!.calls = -1
    expect(recorder.snapshot().slow[0]?.units).toBe(8)
    expect(recorder.snapshot().operations[0]?.calls).toBe(40)
  })
})
