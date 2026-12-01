import { computeSubjectFingerprint, subjectsOverlap } from "../subject-fingerprint.ts"
import type { Task } from "./task-repository.ts"

export class DuplicateTaskError extends Error {
  constructor(subject: string, collision: Task) {
    super(
      `Duplicate task: "${subject}" collides with existing #${collision.id} ("${collision.subject}")`
    )
    this.name = "DuplicateTaskError"
  }
}

/** Find an incomplete task whose subject collides with the requested subject. */
export function findCollidingTask(subject: string, incompleteTasks: readonly Task[]): Task | null {
  const fingerprint = computeSubjectFingerprint(subject)
  return (
    incompleteTasks.find(
      (task) =>
        (task.subjectFingerprint ?? computeSubjectFingerprint(task.subject)) === fingerprint ||
        subjectsOverlap(task.subject, subject)
    ) ?? null
  )
}
