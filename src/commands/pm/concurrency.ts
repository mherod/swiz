import { pmRuntime, withPmRuntime } from "./runtime.ts"

/** Stop scheduling on failure, cancel siblings, and drain writes before stage cleanup. */
export async function forEachConcurrent<T>(
  values: Iterable<T>,
  concurrency: number,
  action: (value: T) => Promise<void>
): Promise<void> {
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error("Package concurrency must be a positive integer")
  const iterator = values[Symbol.iterator]()
  const runtime = pmRuntime()
  const controller = new AbortController()
  const signal = AbortSignal.any([runtime.signal, controller.signal])
  let failed = false
  let failure: unknown
  const worker = async (): Promise<void> => {
    try {
      while (!failed) {
        signal.throwIfAborted()
        const next = iterator.next()
        if (next.done) return
        await action(next.value)
      }
    } catch (error) {
      if (!failed) {
        failed = true
        failure = error
        controller.abort(error)
      }
    }
  }
  await withPmRuntime({ ...runtime, signal }, async () => {
    await Promise.all(Array.from({ length: concurrency }, worker))
  })
  if (failed) throw failure
  signal.throwIfAborted()
}
