import { afterEach, beforeEach, expect, it } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { extractPackage } from "./store.ts"

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "swiz-pm-archive-"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

async function archive(files: Record<string, string>): Promise<Uint8Array<ArrayBuffer>> {
  return new Bun.Archive(files).bytes()
}

it("extracts harmless dot components, including a normalized root manifest", async () => {
  const bytes = await archive({
    "./package/./package.json": '{"name":"leaf","version":"1.0.0"}',
    "package/./dist/index.js": "module.exports = 1",
  })
  const manifest = await extractPackage(bytes, join(root, "unpack"))
  expect(manifest.name).toBe("leaf")
  expect(await Bun.file(join(root, "unpack/dist/index.js")).text()).toBe("module.exports = 1")
})

it("coalesces identical normalized duplicates found in published npm archives", async () => {
  const bytes = await archive({
    "package/package.json": '{"name":"leaf","version":"1.0.0"}',
    "package/index.js": "same",
    "package/./index.js": "same",
  })
  await extractPackage(bytes, join(root, "unpack"))
  expect(await Bun.file(join(root, "unpack/index.js")).text()).toBe("same")
})

it("rejects conflicting normalized collisions before writing package files", async () => {
  const bytes = await archive({
    "package/package.json": '{"name":"leaf","version":"1.0.0"}',
    "package/index.js": "first",
    "package/./index.js": "second",
  })
  await expect(extractPackage(bytes, join(root, "unpack"))).rejects.toThrow("duplicate")
  expect(existsSync(join(root, "unpack"))).toBe(false)
})

it("continues rejecting parent traversal even beside harmless dot components", async () => {
  const bytes = await archive({
    "package/package.json": '{"name":"leaf","version":"1.0.0"}',
    "package/./../escape": "bad",
  })
  await expect(extractPackage(bytes, join(root, "unpack"))).rejects.toThrow("archive path")
  expect(existsSync(join(root, "unpack"))).toBe(false)
  expect(existsSync(join(root, "escape"))).toBe(false)
})
