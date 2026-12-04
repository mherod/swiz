import { expect, test } from "bun:test"
import { join } from "node:path"
import { GhQueryCache } from "./commands/daemon/cache/gh-query-cache.ts"
import { handleGhQuery } from "./commands/daemon/cache-routes.ts"
import { observeGhResult } from "./gh-response.ts"
import { useTempDir } from "./utils/test-utils.ts"

const temp = useTempDir("swiz-query-incident-")

test("daemon incidents fail open without caching absence or retrying the upstream lookup", async () => {
  const cwd = await temp.create()
  let unavailable = true
  let upstreamCalls = 0
  const ghCache = new GhQueryCache(async () => {
    upstreamCalls++
    if (unavailable) {
      observeGhResult({ exitCode: 1, stdout: "", stderr: "HTTP 503: Service Unavailable" })
      return null
    }
    return ["fresh"]
  })
  const context = {
    ghCache,
    touchProject() {},
    registerProjectWatchers() {},
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => handleGhQuery(request, context),
  })
  // PROCESS_CONTRACT_TEST: incident state must survive the daemon HTTP boundary.
  const check = async () => {
    const script = `
      import { ghJsonViaDaemon } from ${JSON.stringify(join(import.meta.dir, "git-helpers.ts"))}
      import { preToolUseDeny, runSwizHook } from ${JSON.stringify(join(import.meta.dir, "SwizHook.ts"))}
      const output = await runSwizHook({
        name: "query-fixture", event: "preToolUse",
        async run() {
          const value = await ghJsonViaDaemon(["pr", "list", "--json", "number"], process.cwd())
          return value ? { systemMessage: "fresh" } : preToolUseDeny("No matching pull request.")
        }
      }, {}, {})
      process.stdout.write(JSON.stringify(output))`
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: cwd,
      SWIZ_DAEMON_PORT: String(server.port),
      AI_TEST_NO_BACKEND: "1",
    }
    for (const key of [
      "BUN_TEST",
      "SWIZ_NO_DAEMON",
      "GIT_COMMITTER_EMAIL",
      "GIT_CONFIG_COUNT",
      "GH_HOST",
      "GH_REPO",
      "GH_MOCK_ISSUES",
      "GH_MOCK_PRS",
      "GH_MOCK_USER",
    ])
      delete env[key]
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(code, err).toBe(0)
    return JSON.parse(out)
  }
  try {
    expect(await check()).toEqual({})
    expect(ghCache.size).toBe(0)
    expect(upstreamCalls).toBe(1)
    unavailable = false
    expect(await check()).toEqual({ systemMessage: "fresh" })
    expect(ghCache.size).toBe(1)
    expect(upstreamCalls).toBe(2)
  } finally {
    await server.stop(true)
  }
}, 15_000)
