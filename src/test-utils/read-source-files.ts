import { join } from "node:path"

/** Read a bounded batch per test worker, preserving input order and surfacing read errors. */
export async function* readSourceFiles(
  paths: readonly string[],
  root?: string
): AsyncGenerator<{ path: string; text: string }> {
  const batchSize = 8
  for (let start = 0; start < paths.length; start += batchSize) {
    const batch = paths.slice(start, start + batchSize)
    yield* await Promise.all(
      batch.map(async (path) => ({
        path,
        text: await Bun.file(root ? join(root, path) : path).text(),
      }))
    )
  }
}
