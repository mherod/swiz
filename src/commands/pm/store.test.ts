import { afterEach, beforeEach, expect, it } from "bun:test"
import { existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PackageCache } from "./package-cache.ts"
import { extractPackage, fetchPackage } from "./store.ts"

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

it("extracts compressed packages with concurrent writes into shared nested directories", async () => {
  const contents = Object.fromEntries(
    Array.from({ length: 64 }, (_, index) => [
      `package/dist/nested/${index}.js`,
      `export default ${index}`,
    ])
  )
  const bytes = await new Bun.Archive(
    { "package/package.json": '{"name":"leaf","version":"1.0.0"}', ...contents },
    { compress: "gzip" }
  ).bytes()
  await extractPackage(bytes, join(root, "unpack"))
  for (const [path, expected] of Object.entries(contents))
    expect(await Bun.file(join(root, "unpack", path.slice("package/".length))).text()).toBe(
      expected
    )
})

it("keeps a shared tarball cache valid when concurrent requests publish the same download", async () => {
  const bytes = await archive({ "package/package.json": '{"name":"leaf","version":"1.0.0"}' })
  const together = Promise.withResolvers<void>()
  let requests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      if (++requests === 2) together.resolve()
      await together.promise
      return new Response(bytes)
    },
  })
  const config = { registry: `http://127.0.0.1:${server.port}/`, storeDir: root, values: {} }
  const pkg = {
    resolution: {
      integrity: `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`,
    },
  }
  try {
    const downloaded = await Promise.all([
      fetchPackage("leaf@1.0.0", pkg, config, false),
      fetchPackage("leaf@1.0.0", pkg, config, false),
    ])
    expect(downloaded).toEqual([bytes, bytes])
    expect(await fetchPackage("leaf@1.0.0", pkg, config, true)).toEqual(bytes)
    const files = await readdir(join(root, "tarballs"))
    expect(files).toHaveLength(1)
    expect(files[0]).toEndWith(".tgz")
  } finally {
    together.resolve()
    await server.stop(true)
  }
})

async function cachedPackage(version = "1.0.0") {
  const bytes = await archive({
    "package/package.json": JSON.stringify({ name: "leaf", version }),
    "package/index.js": "original",
  })
  const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`
  const digest = new Bun.CryptoHasher("sha256").update(integrity).digest("hex")
  const config = { registry: "http://127.0.0.1:1/", storeDir: join(root, "cache"), values: {} }
  const tarball = join(config.storeDir, "tarballs", `${digest}.tgz`)
  await Bun.write(tarball, bytes)
  return {
    config,
    pkg: { resolution: { integrity } },
    entry: join(config.storeDir, ".extracted-v1", digest),
    tarball,
  }
}

it("keeps cached packages independent from lifecycle writes and peer snapshots", async () => {
  const { config, pkg } = await cachedPackage()
  const cache = new PackageCache(config, true)
  const first = join(root, "first")
  const second = join(root, "second")
  await Promise.all([
    cache.install("leaf@1.0.0", pkg, first),
    cache.install("leaf@1.0.0", pkg, second),
  ])
  expect(lstatSync(join(first, "index.js")).ino).not.toBe(lstatSync(join(second, "index.js")).ino)
  await Bun.write(join(first, "index.js"), "lifecycle mutation")
  expect(await Bun.file(join(second, "index.js")).text()).toBe("original")
  const third = join(root, "third")
  await new PackageCache(config, true).install("leaf@1.0.0", pkg, third)
  expect(await Bun.file(join(third, "index.js")).text()).toBe("original")
})

it.skipIf(process.platform !== "darwin")(
  "repairs changed extracted contents from verified tarballs",
  async () => {
    const { config, pkg, entry } = await cachedPackage()
    await new PackageCache(config, true).install("leaf@1.0.0", pkg, join(root, "first"))
    const cached = join(entry, "package/index.js")
    expect(await Bun.file(cached).text()).toBe("original")
    await Bun.write(cached, "modified")
    const second = join(root, "second")
    await new PackageCache(config, true).install("leaf@1.0.0", pkg, second)
    expect(await Bun.file(join(second, "index.js")).text()).toBe("original")
    expect(await Bun.file(cached).text()).toBe("original")
    await Bun.write(join(entry, "state.json"), "broken")
    await new PackageCache(config, true).install("leaf@1.0.0", pkg, join(root, "third"))
    expect(await Bun.file(cached).text()).toBe("original")
  }
)

it("verifies cached tarball integrity before using extracted contents", async () => {
  const { config, pkg, tarball } = await cachedPackage()
  await new PackageCache(config, true).install("leaf@1.0.0", pkg, join(root, "first"))
  await Bun.write(tarball, "corrupt")
  await expect(
    new PackageCache(config, true).install("leaf@1.0.0", pkg, join(root, "second"))
  ).rejects.toThrow("integrity mismatch")
  expect(existsSync(join(root, "second"))).toBe(false)
})

it("falls back to verified extraction when directory cloning cannot create the target", async () => {
  const { config, pkg } = await cachedPackage()
  const cache = new PackageCache(config, true)
  const target = join(root, "existing")
  await Bun.write(join(target, "index.js"), "old")
  await cache.install("leaf@1.0.0", pkg, target)
  expect(await Bun.file(join(target, "index.js")).text()).toBe("original")
  const next = await cachedPackage("2.0.0")
  await cache.install("leaf@2.0.0", next.pkg, join(root, "next"))
  expect((await Bun.file(join(root, "next/package.json")).json()).version).toBe("2.0.0")
  expect(existsSync(next.entry)).toBe(false)
})

it("installs from verified tarballs when the optional extracted cache cannot be populated", async () => {
  const { config, pkg } = await cachedPackage()
  const blocked = join(config.storeDir, ".extracted-v1")
  await Bun.write(blocked, "preserve this file")
  const target = join(root, "installed")
  await new PackageCache(config, true).install("leaf@1.0.0", pkg, target)
  expect(await Bun.file(join(target, "index.js")).text()).toBe("original")
  expect(await Bun.file(blocked).text()).toBe("preserve this file")
})
