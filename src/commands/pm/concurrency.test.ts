import { expect, it } from "bun:test"
import { forEachConcurrent } from "./concurrency.ts"
import { pmRuntime, withPmRuntime } from "./runtime.ts"

it("bounds active work while allowing independent operations to overlap", async () => {
  let active = 0
  let maximum = 0
  let completed = 0
  await forEachConcurrent(
    Array.from({ length: 17 }, (_, index) => index),
    3,
    async () => {
      active++
      maximum = Math.max(maximum, active)
      await Bun.sleep(2)
      active--
      completed++
    }
  )
  expect(maximum).toBe(3)
  expect(completed).toBe(17)
})

it("cancels siblings but drains a started write before reporting the original failure", async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const failed = Promise.withResolvers<void>()
  const failure = new Error("original extraction failure")
  let settled = false
  let finishedWrite = false
  let queuedStarted = false
  const result = forEachConcurrent([0, 1, 2], 2, async (value) => {
    if (value === 0) {
      await started.promise
      throw failure
    }
    if (value === 1) {
      pmRuntime().signal.addEventListener("abort", () => failed.resolve(), { once: true })
      started.resolve()
      await release.promise
      finishedWrite = true
    } else queuedStarted = true
  }).catch((error) => {
    settled = true
    return error
  })
  await failed.promise
  expect(settled).toBe(false)
  expect(finishedWrite).toBe(false)
  release.resolve()
  expect(await result).toBe(failure)
  expect(finishedWrite).toBe(true)
  expect(queuedStarted).toBe(false)
})

it("does not start work after caller cancellation", async () => {
  const controller = new AbortController()
  controller.abort(new Error("caller cancelled"))
  let started = false
  await expect(
    withPmRuntime({ ...pmRuntime(), signal: controller.signal }, () =>
      forEachConcurrent([1, 2], 2, async () => {
        started = true
      })
    )
  ).rejects.toThrow("caller cancelled")
  expect(started).toBe(false)
})
