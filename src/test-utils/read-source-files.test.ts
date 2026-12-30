import { expect, test } from "bun:test"
import { join } from "node:path"
import { useTempDir } from "../utils/test-utils.ts"
import { readSourceFiles } from "./read-source-files.ts"

const tmp = useTempDir("swiz-source-reads-")

test("returns every source in order across full and partial batches", async () => {
  const dir = await tmp.create()
  const paths = Array.from({ length: 17 }, (_, i) => `source-${i}.ts`).reverse()
  for (const path of paths) await Bun.write(join(dir, path), `// ${path}`)
  expect(await Array.fromAsync(readSourceFiles(paths, dir))).toEqual(
    paths.map((path) => ({ path, text: `// ${path}` }))
  )
})

test("surfaces an unreadable source instead of skipping it", async () => {
  const dir = await tmp.create()
  const files = [import.meta.path, join(dir, "missing.ts")]
  await expect(Array.fromAsync(readSourceFiles(files))).rejects.toThrow("ENOENT")
})
