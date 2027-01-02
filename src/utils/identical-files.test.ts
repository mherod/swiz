import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { TMP_ROOT } from "../temp-paths.ts"
import { identicalFiles } from "./identical-files.ts"

test("compares distinct files through the last byte on every check", async () => {
  const dir = await mkdtemp(join(TMP_ROOT, "swiz-identical-"))
  try {
    const left = join(dir, "bun")
    const right = join(dir, "bun.exe")
    const bytes = new Uint8Array(1024 * 1024 + 1).fill(0xff)
    await Bun.write(left, bytes)
    await Bun.write(right, bytes)
    expect(await identicalFiles(left, right)).toBe(true)
    expect(await identicalFiles(right, left)).toBe(true)

    bytes[bytes.length - 1] = 0xfe
    await Bun.write(right, bytes)
    expect(await identicalFiles(left, right)).toBe(false)
    await Bun.write(right, bytes.subarray(0, -1))
    expect(await identicalFiles(left, right)).toBe(false)
    expect(await identicalFiles(dir, dir)).toBe(false)
    await expect(identicalFiles(left, right, AbortSignal.abort())).rejects.toThrow()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
