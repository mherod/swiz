import { expect, test } from "bun:test"
import { join } from "node:path"
import { GhQueryCache } from "./commands/daemon/cache/gh-query-cache.ts"
import { handleGhQuery } from "./commands/daemon/cache-routes.ts"
import { observeGhResult } from "./gh-response.ts"
import { GithubNetworkError } from "./github-network.ts"
import { DaemonBackedIssueStore } from "./issue-store-daemon.ts"
import { useTempDir } from "./utils/test-utils.ts"

const temp = useTempDir("swiz-query-incident-")

test("the shared hook query route accepts reads and rejects writes before executing gh", async () => {
  const cwd = await temp.create()
  const calls: string[][] = []
  const ghCache = new GhQueryCache(async (args) => {
    calls.push(args)
    return []
  })
  const context = { ghCache, touchProject() {}, registerProjectWatchers() {} }
  const invoke = (args: unknown[]) =>
    handleGhQuery(
      new Request("http://localhost/gh-query", {
        method: "POST",
        body: JSON.stringify({ cwd, args }),
      }),
      context
    )
  expect((await invoke(["api", "user", 42])).status).toBe(400)
  for (const args of [
    ["api", "issues", "-F", "title=fixture"],
    ["api", "issues", "-XPUT"],
    ["issue", "close", "1"],
  ]) {
    expect((await invoke(args)).status).toBe(403)
  }
  expect(calls).toEqual([])
  for (const args of [
    ["issue", "list"],
    ["label", "list"],
    ["api", "issues", "-XGET", "-F", "page=2"],
  ]) {
    expect((await invoke(args)).status).toBe(200)
  }
  expect(calls).toHaveLength(3)
})

test.each(["incident", "policy"] as const)(
  "daemon %s never caches absence or retries a rejected lookup",
  async (kind) => {
    const cwd = await temp.create()
    let unavailable = true
    let upstreamCalls = 0
    const ghCache = new GhQueryCache(async () => {
      upstreamCalls++
      if (unavailable) {
        if (kind === "policy") throw new GithubNetworkError("policy")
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
      const first = await check()
      if (kind === "policy") {
        expect(first.hookSpecificOutput.additionalContext).toContain("Network policy")
        expect(first.hookSpecificOutput.permissionDecision).toBeUndefined()
        expect(first.decision).toBeUndefined()
      } else expect(first).toEqual({})
      expect(ghCache.size).toBe(0)
      expect(upstreamCalls).toBe(1)
      unavailable = false
      expect(await check()).toEqual({ systemMessage: "fresh" })
      expect(ghCache.size).toBe(1)
      expect(upstreamCalls).toBe(2)
    } finally {
      await server.stop(true)
    }
  },
  15_000
)

test("one refused daemon query cannot disable unrelated issue reads", async () => {
  let calls = 0
  const store = new DaemonBackedIssueStore(
    Object.assign(
      async () => {
        if (++calls === 1)
          return new Response(null, { status: 403, headers: { "X-Swiz-Github-Network": "tls" } })
        return Response.json({ value: [{ number: 9 }] })
      },
      { preconnect: fetch.preconnect }
    )
  )
  await expect(store.listIssues("fixture/one")).rejects.toThrow("TLS certificate")
  expect(await store.listIssues("fixture/two")).toEqual([{ number: 9 }])
  expect(calls).toBe(2)
})
