import { expect, mock, test } from "bun:test"
import { chmod, rename, symlink, utimes } from "node:fs/promises"
import { join } from "node:path"
import { identicalFiles } from "../../utils/identical-files.ts"
import { useTempDir } from "../../utils/test-utils.ts"
import {
  BUN_COMPARISON_ROUTE,
  DaemonComparisonReader,
  handleBunComparison,
} from "./bun-comparison.ts"
import { BunComparisonCache } from "./cache/bun-comparison-cache.ts"
import { PrivateBunComparisons } from "./cache/bun-comparison-store.ts"

const tmp = useTempDir("swiz-bun-comparison-")

async function executable(path: string, bytes = "build-a") {
  await Bun.write(path, bytes)
  await chmod(path, 0o755)
}

async function fixture() {
  const dir = await tmp.create()
  const left = join(dir, "bun")
  const right = join(dir, "bun.exe")
  const root = join(dir, "store")
  await Promise.all([executable(left), executable(right)])
  const compare = mock(identicalFiles)
  const store = new PrivateBunComparisons(root)
  const cache = new BunComparisonCache(store, compare)
  return { dir, left, right, root, compare, store, cache }
}

test("shares a cold comparison in either direction and invalidates both files", async () => {
  const { dir, left, right, cache, compare } = await fixture()
  const time = new Date("2026-01-01")
  await utimes(right, time, time)
  expect(await Promise.all([cache.get(left, right), cache.get(right, left)])).toEqual([true, true])
  expect(await cache.get(right, left)).toBe(true)
  expect(compare).toHaveBeenCalledTimes(1)

  await Bun.write(right, "build-b")
  await utimes(right, time, time)
  expect(await cache.get(left, right)).toBe(false)
  expect(await cache.get(right, left)).toBe(false)
  expect(compare).toHaveBeenCalledTimes(2)

  const replacement = join(dir, "replacement")
  await executable(replacement, "build-b")
  await rename(replacement, left)
  expect(await cache.get(left, right)).toBe(true)
  expect(compare).toHaveBeenCalledTimes(3)
})

test("follows symlinks again and refuses missing or non-executable targets", async () => {
  const { dir, left, right, cache, compare } = await fixture()
  const link = join(dir, "alias")
  const next = join(dir, "next")
  await symlink(left, link)
  expect(await cache.get(left, link)).toBe(true)
  expect(compare).not.toHaveBeenCalled()
  await symlink(right, next)
  await rename(next, link)
  expect(await cache.get(left, link)).toBe(true)
  await chmod(right, 0o644)
  expect(await cache.get(left, link)).toBe(false)
  await rename(right, next)
  await expect(cache.get(left, link)).rejects.toThrow()
  await executable(right, "build-b")
  expect(await cache.get(left, link)).toBe(false)
  await executable(right, "short")
  expect(await cache.get(left, link)).toBe(false)
  expect(compare).toHaveBeenCalledTimes(2)
})

test("a mid-comparison replacement or read failure cannot populate the cache", async () => {
  const { left, right, compare, cache } = await fixture()
  compare.mockImplementationOnce(async () => {
    await executable(right, "build-b")
    return true
  })
  expect(await cache.get(left, right)).toBe(false)
  compare.mockRejectedValueOnce(new Error("interrupted"))
  await expect(cache.get(left, right)).rejects.toThrow("interrupted")
  expect(await cache.get(left, right)).toBe(false)
  expect(compare).toHaveBeenCalledTimes(3)
})

test("aborting a pending comparison leaves the next attempt free to retry", async () => {
  const { left, right, cache, compare } = await fixture()
  const started = Promise.withResolvers<AbortSignal>()
  compare.mockImplementationOnce(async (_a, _b, signal) => {
    started.resolve(signal!)
    return new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })
    })
  })
  const caller = new AbortController()
  const pending = cache.get(left, right, caller.signal)
  const shared = await started.promise
  caller.abort(new Error("cancelled"))
  await expect(pending).rejects.toThrow("cancelled")
  expect(shared.aborted).toBe(true)
  expect(await cache.get(left, right)).toBe(true)
  await expect(cache.get(left, right, caller.signal)).rejects.toThrow("cancelled")
  expect(compare).toHaveBeenCalledTimes(2)
})

test("fresh CLI clients and a restarted daemon reuse one verified pair", async () => {
  const { left, right, root, cache, compare } = await fixture()
  const alias = join(await tmp.create(), "bun")
  await symlink(left, alias)
  const fallback = mock(identicalFiles)
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      requests.push(new URL(req.url).pathname)
      return handleBunComparison(req, cache, left)
    },
  })
  const client = () =>
    new BunComparisonCache(
      new DaemonComparisonReader(new PrivateBunComparisons(root), server.port),
      fallback
    )
  try {
    expect(await client().get(right, alias)).toBe(true)
    expect(await client().get(left, right)).toBe(true)
    const restarted = new BunComparisonCache(new PrivateBunComparisons(root), compare)
    expect(await restarted.get(left, right)).toBe(true)
    expect(requests).toEqual([BUN_COMPARISON_ROUTE])
    expect(compare).toHaveBeenCalledTimes(1)

    await rename(join(root, "pairs-v1.json"), join(root, "previous"))
    expect(await client().get(left, right)).toBe(true)
    expect(await client().get(right, left)).toBe(true)
    expect(requests).toHaveLength(2)
    expect(compare).toHaveBeenCalledTimes(1)

    await executable(left, "build-b")
    expect(await client().get(left, right)).toBe(false)
    expect(await client().get(right, left)).toBe(false)
    expect(requests).toHaveLength(3)
    expect(compare).toHaveBeenCalledTimes(2)
    expect(fallback).not.toHaveBeenCalled()
  } finally {
    await server.stop(true)
  }
})

test("a changed symlink cannot reuse a result still being read from the shared record", async () => {
  const { left, right, dir, compare } = await fixture()
  const link = join(dir, "alias")
  const next = join(dir, "next")
  await symlink(right, link)
  await executable(next, "build-b")
  const cache = new BunComparisonCache(
    {
      async read() {
        await rename(next, link)
        return true
      },
    },
    compare
  )
  expect(await cache.get(left, link)).toBe(false)
  expect(compare).not.toHaveBeenCalled()
})

test("concurrent daemon writes are serialized and bounded", async () => {
  const { store } = await fixture()
  await Promise.all(Array.from({ length: 18 }, (_, i) => store.save(String(i), i % 2 === 0)))
  expect(await store.read("0")).toBeUndefined()
  expect(await store.read("1")).toBeUndefined()
  expect(await store.read("2")).toBe(true)
  expect(await store.read("17")).toBe(false)
})

test("a loopback reply alone cannot make unequal binaries pass", async () => {
  const { left, right, store, compare } = await fixture()
  await executable(right, "build-b")
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 204 }),
  })
  const reader = new DaemonComparisonReader(store, server.port)
  try {
    expect(await new BunComparisonCache(reader, compare).get(left, right)).toBe(false)
  } finally {
    await server.stop(true)
  }
  expect(await new BunComparisonCache(reader, compare).get(left, right)).toBe(false)
  expect(compare).toHaveBeenCalledTimes(2)
})

test("the daemon rejects arbitrary pairs, unsafe names and caller-supplied decisions", async () => {
  const { left, right, cache, compare } = await fixture()
  const other = join(await tmp.create(), "bun")
  await executable(other)
  for (const input of [[right, other], [left, "bun"], [left, right, true], { equal: true }]) {
    const body = JSON.stringify(input)
    const req = new Request(`http://127.0.0.1${BUN_COMPARISON_ROUTE}`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(body.length) },
      body,
    })
    expect((await handleBunComparison(req, cache, left)).status).toBe(400)
  }
  expect(compare).not.toHaveBeenCalled()
})

test("ignores malformed, shared or symlinked comparison records", async () => {
  const { dir, root, store } = await fixture()
  await store.save("pair", true)
  const file = join(root, "pairs-v1.json")
  expect(await store.read("pair")).toBe(true)
  await chmod(root, 0o755)
  expect(await store.read("pair")).toBeUndefined()
  await chmod(root, 0o700)
  await chmod(file, 0o666)
  expect(await store.read("pair")).toBeUndefined()
  await chmod(file, 0o600)
  const target = join(dir, "target")
  await rename(file, target)
  await symlink(target, file)
  expect(await store.read("pair")).toBeUndefined()
  await store.save("pair", false)
  expect(await store.read("pair")).toBe(false)
  expect(await Bun.file(target).json()).toEqual([["pair", true]])
  await Bun.write(file, "[invalid")
  expect(await store.read("pair")).toBeUndefined()
})
