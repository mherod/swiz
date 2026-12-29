import { afterEach, expect, spyOn, test } from "bun:test"
import { GhQueryCache } from "./commands/daemon/cache/gh-query-cache.ts"
import { handleGhQuery } from "./commands/daemon/cache-routes.ts"
import { getGhCallWindowStats } from "./gh-call-window.ts"
import * as rateLimit from "./gh-rate-limit.ts"
import * as gitHelpers from "./git-helpers.ts"
import { type GithubAccount, githubIdentities } from "./github-identity.ts"
import { GithubTimeoutError } from "./github-incident.ts"
import { GithubNetworkError } from "./github-network.ts"
import { installGithubFetchFixture } from "./utils/github-auth-fixture.ts"

const cwd = import.meta.dir
const user = ["api", "--hostname", "github.com", "/user", "--jq", ".login"]
let restoreFetch: (() => void) | undefined

afterEach(() => {
  restoreFetch?.()
  rateLimit.resetGhRateLimitStateForTests()
})

function account(login: string): GithubAccount {
  return {
    host: "github.com",
    login,
    email: `${login}@example.test`,
    environment: () => ({ GH_TOKEN: `fixture-${login}` }),
    api: async () => {
      throw new Error("Unexpected identity probe")
    },
  }
}

function query(ghCache: GhQueryCache, args: string[]) {
  return handleGhQuery(
    new Request("http://localhost/gh-query", {
      method: "POST",
      body: JSON.stringify({ args, cwd }),
    }),
    { ghCache, touchProject() {}, registerProjectWatchers() {} }
  )
}

test("daemon GET returns a typed filter result bound to the account that keyed the cache", async () => {
  using cli = spyOn(gitHelpers, "ghJson").mockResolvedValue(null)
  using resolve = spyOn(githubIdentities, "resolve").mockResolvedValue(account("first"))
  const calls: unknown[] = []
  restoreFetch = installGithubFetchFixture(undefined, undefined, (url, init) => {
    calls.push([url.href, init?.method, new Headers(init?.headers).get("authorization")])
    return Response.json({ login: calls.length === 1 ? "first" : "second" })
  })
  const cache = new GhQueryCache()
  expect(await (await query(cache, user)).json()).toEqual({ hit: false, value: "first" })
  expect(await (await query(cache, user)).json()).toEqual({ hit: true, value: "first" })
  resolve.mockResolvedValue(account("second"))
  expect(await (await query(cache, user)).json()).toEqual({ hit: false, value: "second" })
  expect(resolve).toHaveBeenCalledTimes(3)
  expect(calls).toEqual([
    ["https://api.github.com/user", "GET", "Bearer fixture-first"],
    ["https://api.github.com/user", "GET", "Bearer fixture-second"],
  ])
  expect(getGhCallWindowStats().used).toBe(2)
  expect(cache.nativeReads).toBe(2)
  expect(cli).not.toHaveBeenCalled()
})

test("daemon pagination combines arrays or preserves pages for --slurp and charges every hop", async () => {
  using cli = spyOn(gitHelpers, "ghJson").mockResolvedValue(null)
  using resolve = spyOn(githubIdentities, "resolve").mockResolvedValue(account("first"))
  restoreFetch = installGithubFetchFixture(undefined, undefined, (url) => {
    if (url.search === "?page=2") return Response.json([2])
    return Response.json([1], {
      headers: { link: '<https://api.github.com/issues?page=2>; rel="next"' },
    })
  })
  const cache = new GhQueryCache()
  const args = ["api", "issues", "--paginate"]
  expect((await cache.get(args, cwd)).value).toEqual([1, 2])
  expect((await cache.get([...args, "--slurp"], cwd)).value).toEqual([[1], [2]])
  expect(getGhCallWindowStats().used).toBe(4)
  expect(cache.nativeReads).toBe(2)
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(cli).not.toHaveBeenCalled()
})

test("a refusal on the next page discards partial results without exposing them or retrying", async () => {
  using cli = spyOn(gitHelpers, "ghJson").mockResolvedValue(null)
  using resolve = spyOn(githubIdentities, "resolve").mockResolvedValue(account("first"))
  restoreFetch = installGithubFetchFixture(undefined, undefined, (url) => {
    if (url.search)
      return new Response("private", {
        status: 403,
        headers: { "x-proxy-error": "blocked-by-policy" },
      })
    return Response.json([1], {
      headers: { link: '<https://api.github.com/issues?page=2>; rel="next"' },
    })
  })
  const cache = new GhQueryCache()
  const response = await query(cache, ["api", "issues", "--paginate"])
  expect(response.status).toBe(403)
  expect(response.headers.get("X-Swiz-Github-Network")).toBe("policy")
  expect(await response.text()).toBe("")
  expect(cache.size).toBe(0)
  expect(getGhCallWindowStats().used).toBe(2)
  expect(resolve).toHaveBeenCalledTimes(1)
  expect(cli).not.toHaveBeenCalled()
})

test("daemon uses the read-only GraphQL plan for supported JSON commands", async () => {
  using cli = spyOn(gitHelpers, "ghJson").mockResolvedValue(null)
  using resolve = spyOn(githubIdentities, "resolve").mockResolvedValue(account("first"))
  const calls: unknown[] = []
  restoreFetch = installGithubFetchFixture(undefined, undefined, (url, init) => {
    calls.push([url.href, init?.method, JSON.parse(String(init?.body))])
    return Response.json({ data: { repository: { result: { nodes: [{ number: 42 }] } } } })
  })
  const args = ["pr", "list", "-R", "org/repo", "--head", "topic", "--json", "number"]
  expect(await new GhQueryCache().get(args, cwd)).toEqual({ hit: false, value: [{ number: 42 }] })
  expect(calls).toEqual([
    [
      "https://api.github.com/graphql",
      "POST",
      {
        query: expect.stringMatching(/^query\(.*pullRequests\(/),
        variables: { owner: "org", name: "repo", head: "topic", limit: 30, states: ["OPEN"] },
      },
    ],
  ])
  expect(resolve).toHaveBeenCalledTimes(1)
  expect(cli).not.toHaveBeenCalled()
})

test("daemon chooses gh up front for an unsupported read and rejects writes before identity lookup", async () => {
  using cli = spyOn(gitHelpers, "ghJson").mockResolvedValue([42])
  using resolve = spyOn(githubIdentities, "resolve").mockResolvedValue(account("first"))
  const cache = new GhQueryCache()
  const args = ["api", "issues", "--jq", "[.[].number]"]
  expect((await query(cache, ["api", "issues", "-f", "title=write"])).status).toBe(403)
  expect(resolve).not.toHaveBeenCalled()
  expect(await cache.get(args, cwd)).toEqual({ hit: false, value: [42] })
  expect(cli).toHaveBeenCalledTimes(1)
  expect(cli).toHaveBeenCalledWith(args, cwd)
  expect(getGhCallWindowStats().used).toBe(0)
  expect(cache.nativeReads).toBe(0)
})

test.each([
  [403, "blocked-by-policy", 403, "X-Swiz-Github-Network", "policy"],
  [407, "", 403, "X-Swiz-Github-Network", "authentication"],
  [503, "", 503, "X-Swiz-Github-Incident", "1"],
  [429, "", 429, "", ""],
  [401, "", 200, "", ""],
  [404, "", 200, "", ""],
  [200, "", 200, "", ""],
] as const)(
  "daemon handles upstream HTTP %i without a CLI replay or a cached failure",
  async (status, marker, expected, header, kind) => {
    using cli = spyOn(gitHelpers, "ghJson").mockResolvedValue(null)
    using resolve = spyOn(githubIdentities, "resolve").mockResolvedValue(account("first"))
    let calls = 0
    restoreFetch = installGithubFetchFixture(undefined, undefined, () => {
      calls++
      return new Response("invalid JSON", { status, headers: { "x-proxy-error": marker } })
    })
    const cache = new GhQueryCache()
    const response = await query(cache, user)
    expect(response.status).toBe(expected)
    if (header) expect(response.headers.get(header)).toBe(kind)
    if (expected === 200) expect(await response.json()).toEqual({ hit: false, value: null })
    expect(cache.size).toBe(0)
    expect(calls).toBe(1)
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(cli).not.toHaveBeenCalled()
  }
)

test("a denied identity lookup cannot use a previous cache entry", async () => {
  using cli = spyOn(gitHelpers, "ghJson").mockResolvedValue(null)
  using resolve = spyOn(githubIdentities, "resolve").mockResolvedValue(account("first"))
  restoreFetch = installGithubFetchFixture("first")
  const cache = new GhQueryCache()
  expect((await cache.get(user, cwd)).value).toBe("first")
  resolve.mockRejectedValue(new GithubNetworkError("tls"))
  const denied = await query(cache, user)
  expect(denied.status).toBe(403)
  expect(denied.headers.get("X-Swiz-Github-Network")).toBe("tls")
  expect(cache.hits).toBe(0)
  expect(getGhCallWindowStats().used).toBe(1)
  expect(cli).not.toHaveBeenCalled()
})

test("hook client retries locally only when the daemon connection was refused", async () => {
  const keys = [
    "BUN_TEST",
    "SWIZ_NO_DAEMON",
    "GIT_COMMITTER_EMAIL",
    "GIT_CONFIG_COUNT",
    "GH_HOST",
    "GH_REPO",
    "GH_MOCK_ISSUES",
    "GH_MOCK_PRS",
    "GH_MOCK_USER",
  ]
  const saved = new Map(keys.map((key) => [key, process.env[key]]))
  using which = spyOn(Bun, "which").mockReturnValue("/fixture/gh")
  using direct = spyOn(rateLimit, "acquireGhSlot").mockRejectedValue(new Error("direct lookup"))
  using daemon = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response("malformed"))
    .mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"))
    .mockRejectedValueOnce(Object.assign(new Error("reset"), { code: "ECONNRESET" }))
    .mockRejectedValueOnce(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))
  try {
    for (const key of keys) delete process.env[key]
    const read = () => gitHelpers.ghJsonViaDaemon(user, cwd)
    expect(await read()).toBeNull()
    expect(await read()).toBeNull()
    await expect(read()).rejects.toThrow(GithubTimeoutError)
    expect(await read()).toBeNull()
    expect(direct).not.toHaveBeenCalled()
    await expect(read()).rejects.toThrow("direct lookup")
    expect(direct).toHaveBeenCalledTimes(1)
    expect(daemon).toHaveBeenCalledTimes(5)
    expect(which).toHaveBeenCalledWith("gh")
  } finally {
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value
  }
})
