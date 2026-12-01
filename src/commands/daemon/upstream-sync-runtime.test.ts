import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { UpstreamSyncRuntime } from "./upstream-sync-runtime.ts"

const fixtures: string[] = []
afterAll(async () => {
  await Promise.all(fixtures.map((path) => rm(path, { recursive: true, force: true })))
})

async function createRuntime(): Promise<UpstreamSyncRuntime> {
  const dir = await mkdtemp(join(tmpdir(), "swiz-upstream-worker-"))
  fixtures.push(dir)
  const path = join(dir, "worker.ts")
  await Bun.write(
    path,
    `
    self.onmessage = ({ data }) => {
      if (data.type === "close") process.exit(0)
      if (data.type !== "sync" || data.repo === "hold") return
      if (data.repo === "failure") {
        self.postMessage({ id: data.id, ok: false }); return
      }
      const until = performance.now() + 200
      while (performance.now() < until) {}
      self.postMessage({ id: data.id, ok: true, result: { fetchOk: true } })
    }
  `
  )
  return new UpstreamSyncRuntime(pathToFileURL(path))
}

describe("UpstreamSyncRuntime", () => {
  test("keeps HTTP responsive while sync performs synchronous work", async () => {
    const runtime = await createRuntime()
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") })
    try {
      const work = runtime.run("repo", tmpdir())
      let finished = false
      void work.then(() => {
        finished = true
      })
      const response = await fetch(server.url)
      expect(await response.text()).toBe("ok")
      expect(finished).toBe(false)
      expect(await work).toMatchObject({ fetchOk: true })
    } finally {
      runtime.close()
      await server.stop(true)
    }
  })

  test("settles cancelled calls and allows the next sync", async () => {
    const runtime = await createRuntime()
    const controller = new AbortController()
    try {
      const work = runtime.run("hold", tmpdir(), controller.signal)
      controller.abort()
      await expect(work).rejects.toMatchObject({ code: "ABORTED" })
      expect(await runtime.run("repo", tmpdir())).toMatchObject({ fetchOk: true })
    } finally {
      runtime.close()
    }
  })

  test("rejects remote failures and settles pending calls on shutdown", async () => {
    const runtime = await createRuntime()
    try {
      await expect(runtime.run("failure", tmpdir())).rejects.toMatchObject({ code: "REMOTE" })
      const work = runtime.run("hold", tmpdir())
      runtime.close()
      await expect(work).rejects.toMatchObject({ code: "CLOSED" })
      await expect(runtime.run("repo", tmpdir())).rejects.toMatchObject({ code: "CLOSED" })
    } finally {
      runtime.close()
    }
  })
})
