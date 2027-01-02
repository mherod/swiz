import { afterEach, expect, test } from "bun:test"
import { chmod, mkdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import { nativeApiPlan } from "./gh-api-command.ts"
import { GhCallLimitReached, getGhCallWindowStats, reserveGhCall } from "./gh-call-window.ts"
import { nativeJsonPlan } from "./gh-json-command.ts"
import { resetGhRateLimitStateForTests } from "./gh-rate-limit.ts"
import { githubApiUrl, requestGithub } from "./github-http.ts"
import { createGithubIdentityProbe } from "./github-identity-probe.ts"
import { identityTimingSummary, withIdentityTiming } from "./github-identity-timing.ts"
import { GithubNetworkError } from "./github-network.ts"
import { installGithubFetchFixture, writeGithubFetchPreload } from "./utils/github-auth-fixture.ts"
import { useTempDir } from "./utils/test-utils.ts"

const temp = useTempDir("swiz-native-github-")
const credentials = { host: "github.com", token: "fixture-credential" }
const cli = join(import.meta.dir, "../index.ts")
let restoreFetch: (() => void) | undefined
afterEach(() => {
  restoreFetch?.()
  resetGhRateLimitStateForTests()
})

test("binds REST and GraphQL to each verified host and rejects foreign destinations", () => {
  expect(githubApiUrl("github.com", "user").href).toBe("https://api.github.com/user")
  expect(githubApiUrl("tenant.ghe.com", "graphql").href).toBe("https://api.tenant.ghe.com/graphql")
  expect(githubApiUrl("git.example.test", "/user").href).toBe(
    "https://git.example.test/api/v3/user"
  )
  expect(githubApiUrl("git.example.test", "graphql").href).toBe(
    "https://git.example.test/api/graphql"
  )
  for (const endpoint of [
    "//other.example/path",
    "https://other.example/path",
    "http://api.github.com/user",
    "https://someone@api.github.com/user",
    "\\other.example",
  ]) {
    expect(() => githubApiUrl("github.com", endpoint)).toThrow()
  }
  expect(() => githubApiUrl("git.example.test", "../login")).toThrow()
})

test("counts network hops and refuses a cross-origin credential redirect", async () => {
  const calls: string[] = []
  restoreFetch = installGithubFetchFixture(undefined, undefined, (url, init) => {
    calls.push(url.href)
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-credential")
    return Response.redirect(
      url.pathname === "/start" ? "https://api.github.com/final" : "https://other.example/private"
    )
  })
  await expect(requestGithub(credentials, "start")).rejects.toThrow("verified HTTPS origin")
  expect(calls).toEqual(["https://api.github.com/start", "https://api.github.com/final"])
  expect(getGhCallWindowStats().used).toBe(2)
  await expect(
    requestGithub(credentials, "user", { headers: new Headers({ authorization: "different" }) })
  ).rejects.toThrow("Cannot override")
  expect(calls).toHaveLength(2)
})

test("native responses honor Retry-After and share the CLI cooldown", async () => {
  let calls = 0
  restoreFetch = installGithubFetchFixture(undefined, undefined, () => {
    calls++
    return Response.json(
      { message: "slow down" },
      { status: 429, headers: { "retry-after": "120" } }
    )
  })
  await expect(requestGithub(credentials, "user")).rejects.toThrow(GhCallLimitReached)
  expect(getGhCallWindowStats().incident?.retryAt).toBeGreaterThan(Date.now() + 110_000)
  expect(reserveGhCall).toThrow(GhCallLimitReached)
  await expect(requestGithub(credentials, "user")).rejects.toThrow(GhCallLimitReached)
  expect(calls).toBe(1)
})

test("HTTP admits the hundredth shared call and skips the next without contacting GitHub", async () => {
  let calls = 0
  restoreFetch = installGithubFetchFixture(undefined, undefined, () => {
    calls++
    return Response.json({})
  })
  for (let i = 0; i < 99; i++) reserveGhCall()
  expect((await requestGithub(credentials, "user")).response.status).toBe(200)
  await expect(requestGithub(credentials, "user")).rejects.toThrow(GhCallLimitReached)
  expect(getGhCallWindowStats().used).toBe(100)
  expect(calls).toBe(1)
})

test("a transport timeout reports unavailable verification and records HTTP request timing", async () => {
  restoreFetch = installGithubFetchFixture(undefined, undefined, () => {
    throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })
  })
  const check = () =>
    createGithubIdentityProbe()(["gh", "api", "--hostname", "github.com", "user"], {
      cwd: import.meta.dir,
      env: { GH_TOKEN: credentials.token },
    })
  await withIdentityTiming(async () => {
    await expect(check()).rejects.toThrow("GitHub identity verification is unavailable")
    expect(identityTimingSummary()).toMatch(/\(request \d+ms, timeout\)/)
  })
  expect(getGhCallWindowStats().incident).toBeUndefined()
  await expect(check()).rejects.toThrow(GhCallLimitReached)
  expect(getGhCallWindowStats().incident?.reason).toContain("identity verification timeout")
})

function interruptedErrorResponse(status: number, headers?: HeadersInit) {
  const body = new ReadableStream({
    pull() {
      throw new DOMException("Timed out reading the response body", "TimeoutError")
    },
  })
  return new Response(body, { status, headers })
}

test.each([401, 403, 407, 451])(
  "HTTP %i remains a denial if its error body times out",
  async (status) => {
    restoreFetch = installGithubFetchFixture(undefined, undefined, () =>
      interruptedErrorResponse(status)
    )
    const check = () =>
      createGithubIdentityProbe()(["gh", "api", "--hostname", "github.com", "user"], {
        cwd: import.meta.dir,
        env: { GH_TOKEN: credentials.token },
      })
    for (let i = 0; i < 2; i++) {
      if (status === 407) {
        await expect(check()).rejects.toMatchObject({
          name: GithubNetworkError.name,
          kind: "authentication",
        })
        continue
      }
      expect(await check()).toMatchObject({
        exitCode: 1,
        timedOut: false,
        stderr: expect.stringContaining(`HTTP ${status}`),
      })
    }
    expect(getGhCallWindowStats().incident).toBeUndefined()
  }
)

test("a 403 with Retry-After retains its cooldown when its error body times out", async () => {
  restoreFetch = installGithubFetchFixture(undefined, undefined, () =>
    interruptedErrorResponse(403, { "retry-after": "120" })
  )
  await expect(requestGithub(credentials, "user")).rejects.toThrow(GhCallLimitReached)
  expect(getGhCallWindowStats().incident?.reason).toBe("GitHub rate limit")
  expect(getGhCallWindowStats().incident?.retryAt).toBeGreaterThan(Date.now() + 110_000)
})

test("cancelling a request after response headers still cancels the request", async () => {
  const caller = new AbortController()
  restoreFetch = installGithubFetchFixture(undefined, undefined, () => {
    caller.abort(new Error("Cancelled by caller"))
    return interruptedErrorResponse(403)
  })
  await expect(requestGithub(credentials, "user", { signal: caller.signal })).rejects.toThrow(
    "Cancelled by caller"
  )
  expect(getGhCallWindowStats().incident).toBeUndefined()
})

test("an incomplete successful identity response still times out", async () => {
  restoreFetch = installGithubFetchFixture(undefined, undefined, () =>
    interruptedErrorResponse(200)
  )
  await expect(requestGithub(credentials, "user")).rejects.toThrow("request timed out")
  await expect(requestGithub(credentials, "user")).rejects.toThrow(GhCallLimitReached)
})

test("falls back before dispatch for unsupported CLI features", () => {
  for (const args of [
    ["api", "user", "--template", "{{.login}}"],
    ["api", "repos/x/y", "-F", "labels[]=new"],
    ["api", "graphql", "--paginate", "-f", "query={}"],
    ["api", "a", "-F", "id=9007199254740993"],
    ["api", "a", "-X", "bad method"],
    ["api", "repos/o/r/actions/runs/2/logs"],
  ])
    expect(nativeApiPlan(args)).toBeNull()
  for (const args of [
    ["pr", "checkout", "1"],
    ["pr", "view", "1", "--web"],
    ["pr", "list", "--json", "reviews"],
    ["pr", "list", "--author", "@me", "--json", "title"],
  ])
    expect(nativeJsonPlan(args)).toBeNull()
})

// PROCESS_CONTRACT_TEST: exercise the normal CLI with isolated credentials, intercepted fetch and an observable gh fallback.
async function fixture() {
  const home = await temp.create()
  const bin = join(home, "bin")
  await mkdir(bin)
  await symlink(Bun.which("git")!, join(bin, "git"))
  const gh = join(bin, "gh")
  await Bun.write(
    gh,
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/gh-log"\nprintf "fallback %s\\n" "$1"\n'
  )
  await chmod(gh, 0o755)
  const preload = await writeGithubFetchPreload(
    home,
    "fixture",
    "test@example.com",
    `(url, init) => {
    const method = init.method ?? "GET"
    if (new Headers(init.headers).get("authorization") !== "Bearer fixture-credential") throw Error("incorrect binding")
    const raw = init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : init.body
    appendFileSync(process.env.HOME + "/requests", JSON.stringify({ path: url.pathname + url.search, method, body: raw }) + "\\n")
    if (url.pathname === "/repos/acme/sample/issues" && method === "POST") return Response.json({ number: 12 })
    if (url.pathname === "/pages") return Response.json(url.search ? [2] : [1], { headers: url.search ? {} : { link: '<https://api.github.com/pages?page=2>; rel="next"' } })
    if (url.pathname === "/graphql") {
      const { query } = JSON.parse(raw)
      if (query.includes("viewer")) return Response.json({ data: { viewer: { login: "fixture" } } })
      if (query.includes("issues(")) return Response.json({ data: { repository: { result: { nodes: [{ number: 8 }] } } } })
      if (query.includes("defaultBranchRef")) return Response.json({ data: { repository: { defaultBranchRef: { name: "main" } } } })
      return Response.json({ data: { repository: { result: { title: "Verified PR" } } } })
    }
    if (url.pathname === "/guarded" && method === "POST")
      return new Response("sensitive proxy message", { status: 403, headers: { "X-Proxy-Error": "blocked-by-method-policy" } })
    if (url.pathname === "/guarded") return Response.json({ ok: true })
    if (url.pathname === "/unavailable") return Response.json({ message: "Unavailable" }, { status: 503 })
  }`
  )
  const env = {
    HOME: home,
    LC_ALL: "C",
    PATH: `${bin}:/usr/bin:/bin`,
    GH_TOKEN: credentials.token,
    GH_REPO: "acme/sample",
    GH_HOST: "github.com",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "test@example.com",
    SWIZ_DIRECT: "1",
    SWIZ_NO_DAEMON: "1",
  }
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, "--preload", preload, cli, "gh", ...args], {
      cwd: home,
      env,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    })
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { code, stdout, stderr }
  }
  return { home, run }
}

test("the CLI verifies identity and sends REST writes, paginated reads and PR JSON over HTTP", async () => {
  const { home, run } = await fixture()
  expect(await run("--identity")).toMatchObject({ code: 0, stderr: "" })
  expect(
    await run(
      "api",
      "repos/{owner}/{repo}/issues",
      "-f",
      "title=hello",
      "-F",
      "locked=false",
      "--jq",
      ".number"
    )
  ).toEqual({ code: 0, stdout: "12\n", stderr: "" })
  expect(await run("api", "pages", "--paginate", "--slurp")).toEqual({
    code: 0,
    stdout: "[[1],[2]]\n",
    stderr: "",
  })
  expect(await run("pr", "view", "42", "--json", "title", "--jq", ".title")).toEqual({
    code: 0,
    stdout: "Verified PR\n",
    stderr: "",
  })
  const requests = (await Bun.file(join(home, "requests")).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  const write = requests.filter((req) => req.method === "POST" && req.path.endsWith("/issues"))
  expect(write).toHaveLength(1)
  expect(JSON.parse(write[0].body)).toEqual({ title: "hello", locked: false })
  expect(JSON.parse(requests.find((req) => req.path === "/graphql").body).variables).toEqual({
    owner: "acme",
    name: "sample",
    number: 42,
  })
  expect(await Bun.file(join(home, "gh-log")).exists()).toBe(false)
  expect(await run("extension", "list")).toEqual({
    code: 0,
    stdout: "fallback extension\n",
    stderr: "",
  })
  expect(await Bun.file(join(home, "gh-log")).text()).toBe("extension list\n")
}, 25_000)

test("native GraphQL, JSON input and named reads preserve arguments and projections", async () => {
  const { home, run } = await fixture()
  const input = join(home, "payload.json")
  await Bun.write(input, '{"title":"from file"}')
  expect(
    await run(
      "api",
      "repos/acme/sample/issues",
      "--input",
      input,
      "-F",
      "page=2",
      "--jq",
      ".number"
    )
  ).toEqual({
    code: 0,
    stdout: "12\n",
    stderr: "",
  })
  expect(
    await run(
      "api",
      "graphql",
      "-f",
      "query=query Viewer { viewer { login } }",
      "-F",
      "id=12",
      "--jq",
      ".data.viewer.login"
    )
  ).toEqual({ code: 0, stdout: "fixture\n", stderr: "" })
  expect(
    await run(
      "issue",
      "list",
      "-R",
      "acme/issues",
      "--state",
      "closed",
      "-L",
      "3",
      "--json",
      "number"
    )
  ).toEqual({ code: 0, stdout: '[{"number":8}]\n', stderr: "" })
  expect(
    await run(
      "repo",
      "view",
      "acme/other",
      "--json",
      "defaultBranchRef",
      "--jq",
      ".defaultBranchRef.name"
    )
  ).toEqual({ code: 0, stdout: "main\n", stderr: "" })
  const requests = (await Bun.file(join(home, "requests")).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  expect(requests.find((req) => req.path === "/repos/acme/sample/issues?page=2")).toMatchObject({
    method: "POST",
    body: '{"title":"from file"}',
  })
  const [raw, issues, repository] = requests
    .filter((req) => req.path === "/graphql")
    .map((req) => JSON.parse(req.body))
  expect(raw).toEqual({ query: "query Viewer { viewer { login } }", variables: { id: 12 } })
  expect(issues.variables).toEqual({ owner: "acme", name: "issues", states: ["CLOSED"], limit: 3 })
  expect(repository.variables).toEqual({ owner: "acme", name: "other" })
  expect(await Bun.file(join(home, "gh-log")).exists()).toBe(false)
  expect(await run("api", "user", "--template", "{{.login}}")).toEqual({
    code: 0,
    stdout: "fallback api\n",
    stderr: "",
  })
  expect(await Bun.file(join(home, "gh-log")).text()).toBe("api user --template {{.login}}\n")
}, 25_000)

test("a refused write stays private and a subsequent allowed read works", async () => {
  const { home, run } = await fixture()
  const refused = await run("api", "guarded", "-X", "POST")
  expect(refused).toMatchObject({ code: 1, stdout: "" })
  expect(refused.stderr).toContain("Network policy")
  expect(refused.stderr).not.toContain("sensitive proxy message")
  expect(await run("api", "guarded")).toEqual({ code: 0, stdout: '{"ok":true}', stderr: "" })
  const calls = (await Bun.file(join(home, "requests")).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  expect(calls.filter((r) => r.path === "/guarded").map((r) => r.method)).toEqual(["POST", "GET"])
  expect(await Bun.file(join(home, "gh-log")).exists()).toBe(false)
}, 15_000)

test("a failed native write never replays through gh and a repeated 503 skips silently", async () => {
  const { home, run } = await fixture()
  expect((await run("api", "unavailable", "-X", "POST")).code).toBe(1)
  expect(await run("api", "unavailable", "-X", "POST")).toEqual({
    code: 75,
    stdout: "",
    stderr: "",
  })
  const calls = await Bun.file(join(home, "requests")).text()
  expect(await run("extension", "list")).toEqual({ code: 75, stdout: "", stderr: "" })
  expect(await Bun.file(join(home, "gh-log")).exists()).toBe(false)
  expect(await Bun.file(join(home, "requests")).text()).toBe(calls)
}, 15_000)
