import { createSubjectMatcher } from "../subject-fingerprint.ts"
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
export function findCollidingTask(
  subject: string,
  incompleteTasks: readonly Task[],
  excludeTaskId?: string
): Task | null {
  const matches = createSubjectMatcher(subject)
  return incompleteTasks.find((task) => task.id !== excludeTaskId && matches(task.subject)) ?? null
}
