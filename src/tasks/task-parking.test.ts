import { afterEach, describe, expect, test } from "bun:test"
import {
  applyTaskListEvent,
  applyTaskUpdateEvent,
  getSessionEventState,
  needsReconciliation,
  pruneSession,
} from "./task-event-state.ts"
import type { Task } from "./task-repository.ts"
import { applyStatusTransition } from "./task-service.ts"

const sessionId = "task-parking-regression"
afterEach(() => pruneSession(sessionId))

describe("parking blocked tasks", () => {
  test("preserves progress and dependencies without recording completion", () => {
    const task: Task = {
      id: "1",
      subject: "Validate repair",
      description: "Waiting for a peer's compatible changes",
      status: "in_progress",
      blocks: ["delivery"],
      blockedBy: ["peer"],
      elapsedMs: 2000,
      statusChangedAt: new Date(10_000).toISOString(),
      startedAt: 10_000,
    }
    applyStatusTransition(task, "pending", new Date(15_000).toISOString(), 15_000)
    expect(task.status).toBe("pending")
    expect(task.elapsedMs).toBe(7000)
    expect(task.blocks).toEqual(["delivery"])
    expect(task.blockedBy).toEqual(["peer"])
    expect(task.completedAt).toBeNull()
    expect(task.completionEvidence).toBeUndefined()
    expect(task.completionTimestamp).toBeUndefined()

    applyStatusTransition(task, "in_progress", new Date(25_000).toISOString(), 25_000)
    expect(task.elapsedMs).toBe(7000)
    applyStatusTransition(task, "completed", new Date(28_000).toISOString(), 28_000)
    expect(task.elapsedMs).toBe(10_000)
  })

  test("event-state accepts parking without a false reconciliation loop", () => {
    applyTaskListEvent(sessionId, [{ id: "1", status: "in_progress", subject: "Validate repair" }])
    applyTaskUpdateEvent(sessionId, "1", { status: "pending" })
    expect(getSessionEventState(sessionId)?.[0]?.status).toBe("pending")
    expect(needsReconciliation(sessionId)).toBe(false)
    applyTaskUpdateEvent(sessionId, "1", { status: "completed" })
    expect(getSessionEventState(sessionId)?.[0]?.status).toBe("pending")
    expect(needsReconciliation(sessionId)).toBe(true)
  })
})
