import { describe, expect, test } from "bun:test"
import { computeSubjectFingerprint } from "../subject-fingerprint.ts"
import { DuplicateTaskError, findCollidingTask } from "./task-collisions.ts"
import type { Task } from "./task-repository.ts"
import { validateTaskCollision } from "./task-service.ts"

function pending(subject: string, subjectFingerprint?: string, id = "1"): Task {
  return {
    id,
    subject,
    status: "pending",
    description: "",
    blocks: [],
    blockedBy: [],
    subjectFingerprint,
  }
}

describe("findCollidingTask (#988)", () => {
  test.each([
    [1, 2],
    [12, 34],
    [1, 12],
    [843, 928],
  ])("keeps issue #%i separate from #%i", (first, second) => {
    const a = `Close #${first} via a referencing commit`
    const b = `Close #${second} via a referencing commit`
    const fingerprint = computeSubjectFingerprint(a)
    expect(fingerprint).not.toBe(computeSubjectFingerprint(b))
    expect(findCollidingTask(b, [pending(a)])).toBeNull()
    expect(findCollidingTask(b, [pending(a, fingerprint)])).toBeNull()
  })

  test("an obsolete stored fingerprint cannot hide the actual target", () => {
    const subject = "Check push for #12"
    const stale = pending("Verify push for #7", computeSubjectFingerprint(subject))
    const match = pending("Verify push for #12")
    expect(findCollidingTask(subject, [stale, match])).toBe(match)
  })

  test("a legacy publish fingerprint does not block a push", () => {
    const push = "Push release notes"
    const legacy = pending("Publish release notes", computeSubjectFingerprint(push))
    expect(findCollidingTask(push, [legacy])).toBeNull()
    expect(findCollidingTask("Publish release notes", [legacy])).toBe(legacy)
    // Reordered words still match through exact fingerprint inputs, even when
    // the leading verb differs and the persisted fingerprint is out of date.
    expect(findCollidingTask("Release notes to publish", [legacy])).toBe(legacy)
  })

  test("excludes a task's own id while still detecting another colliding task (#993)", () => {
    const subject = "File dispatch-timeout follow-up issues on GitHub"
    const self = pending(subject, undefined, "349d-173")
    const other = pending(subject, undefined, "349d-174")

    expect(findCollidingTask(subject, [self], self.id)).toBeNull()
    expect(() => validateTaskCollision(subject, [self], self.id)).not.toThrow()

    expect(findCollidingTask(subject, [self, other], self.id)).toBe(other)
    expect(() => validateTaskCollision(subject, [self, other], self.id)).toThrow(DuplicateTaskError)
  })
})
