import { Database } from "bun:sqlite"
import { expect, spyOn, test } from "bun:test"
import { chmod, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { GhQueryCache } from "./commands/daemon/cache/gh-query-cache.ts"
import {
  assertGhCallAvailable,
  GH_CALL_LIMIT_EXIT_CODE,
  GhCallLimitReached,
  ghCallLimitMessage,
  recordGhIncident,
  reserveGhCall,
  setGhCallWindowForTests,
  shouldAnnounceGithubDeferral,
} from "./gh-call-window.ts"
import { observeGhResult } from "./gh-response.ts"
import { deferredGithubCheck, optionalGithubCheck } from "./github-advisories.ts"
import { GithubIdentityTimeout } from "./github-identity-probe.ts"
import { GithubConnectionError, GithubTimeoutError } from "./github-incident.ts"
import { preToolUseDeny, runSwizHook } from "./SwizHook.ts"
import { githubIdentityShellFixture, writeGithubFetchPreload } from "./utils/github-auth-fixture.ts"
import { useTempDir } from "./utils/test-utils.ts"

const temp = useTempDir("swiz-gh-window-")
const modulePath = join(import.meta.dir, "gh-call-window.ts")
const cli = join(import.meta.dir, "../index.ts")
const shim = join(import.meta.dir, "../hooks/shim.sh")

function fill(slots: number): void {
  for (let i = 0; i < slots; i++) reserveGhCall()
}

test("100 calls fit in a rolling minute and only expired slots reopen", () => {
  const now = spyOn(Date, "now").mockReturnValue(100_000)
  try {
    fill(1)
    now.mockReturnValue(159_999)
    fill(99)
    expect(assertGhCallAvailable).toThrow(GhCallLimitReached)
    expect(reserveGhCall).toThrow(GhCallLimitReached)
    now.mockReturnValue(160_000)
    assertGhCallAvailable()
    fill(1)
    expect(reserveGhCall).toThrow(GhCallLimitReached)
    now.mockReturnValue(219_999)
    fill(99)
    expect(reserveGhCall).toThrow(GhCallLimitReached)
  } finally {
    now.mockRestore()
  }
})

test("the skip message names the active limit and when to retry", () => {
  const now = spyOn(Date, "now").mockReturnValue(100_000)
  try {
    expect(ghCallLimitMessage("issue")).toContain("a GitHub call limit was reached")
    fill(1)
    now.mockReturnValue(120_000)
    fill(99)
    expect(ghCallLimitMessage("issue")).toEndWith("is used up. Retry in 40s.")
    recordGhIncident("HTTP 503", true)
    expect(ghCallLimitMessage("issue")).toEndWith("are paused (HTTP 503). Retry in 60s.")
  } finally {
    now.mockRestore()
  }
})

// PROCESS_CONTRACT_TEST: separate CLI and shell processes must share the quota.
// The gh wrapper and shim exit silently; other CLI commands explain the skip on stderr.
async function run(command: string[], home: string) {
  const preload = join(home, "github-fetch-fixture.ts")
  const argv =
    command[0] === process.execPath && (await Bun.file(preload).exists())
      ? [process.execPath, "--preload", preload, ...command.slice(1)]
      : command
  const proc = Bun.spawn(argv, {
    cwd: home,
    env: {
      HOME: home,
      LC_ALL: "C",
      PATH: `${home}/bin:${process.env.PATH}`,
      GH_HOST: "github.com",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "test@example.com",
      SWIZ_NO_DAEMON: "1",
      SWIZ_DIRECT: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { code, out, err }
}

test("concurrent processes share exactly 100 admissions across restarts", async () => {
  const home = await temp.create()
  const worker = `import { reserveGhCall, GhCallLimitReached } from ${JSON.stringify(modulePath)}
    let admitted = 0
    for (let i = 0; i < 60; i++) {
      try { reserveGhCall(); admitted++ }
      catch (error) { if (!(error instanceof GhCallLimitReached)) throw error }
    }
    process.stdout.write(String(admitted))`
  const results = await Promise.all(
    Array.from({ length: 4 }, () => run([process.execPath, "-e", worker], home))
  )
  for (const result of results) {
    expect(result.code).toBe(0)
    expect(result.err).toBe("")
  }
  expect(results.reduce((sum, result) => sum + Number(result.out), 0)).toBe(100)
  expect(await run([process.execPath, modulePath], home)).toEqual({
    code: GH_CALL_LIMIT_EXIT_CODE,
    out: "",
    err: "",
  })
})

test("standalone Stop workers announce each deferral once and resume after recovery", async () => {
  const home = await temp.create()
  const check = (deferred: boolean) =>
    run(
      [
        process.execPath,
        "-e",
        `import { shouldAnnounceGithubDeferral } from ${JSON.stringify(modulePath)};
    process.stdout.write(String(shouldAnnounceGithubDeferral('session', '/repo', ${deferred})))`,
      ],
      home
    )
  const notices = await Promise.all([check(true), check(true)])
  for (const result of notices) expect(result.code, result.err).toBe(0)
  expect(notices.map((result) => result.out).sort()).toEqual(["false", "true"])
  expect((await check(false)).out).toBe("false")
  expect((await check(true)).out).toBe("true")
})

test("a busy Stop worker cannot claim a duplicate deferral notice", async () => {
  const path = join(await temp.create(), "gh-calls.db")
  setGhCallWindowForTests(path)
  const announce = (session: string) => shouldAnnounceGithubDeferral(session, "/repo", true)
  const writer = new Database(path)
  try {
    expect(announce("existing")).toBe(true)
    writer.exec("BEGIN IMMEDIATE")
    expect(announce("existing")).toBe(false)
    expect(announce("new")).toBe(false)
    writer.exec("ROLLBACK")
    expect(announce("existing")).toBe(false)
    expect(announce("new")).toBe(true)
    expect(announce("new")).toBe(false)
  } finally {
    writer.close()
    setGhCallWindowForTests(":memory:")
  }
})

async function fixtureHome(slots: number, business = "", httpResponse = ""): Promise<string> {
  const home = await temp.create()
  setGhCallWindowForTests(join(home, ".cache", "swiz", "gh-calls.db"))
  fill(slots)
  await mkdir(join(home, "bin"))
  await writeGithubFetchPreload(
    home,
    "fixture",
    "test@example.com",
    `async (url, init) => {
    appendFileSync(process.env.HOME + "/calls", "http " + (init.method ?? "GET") + " " + url.pathname + "\\n")
    ${httpResponse}
  }`
  )
  const gh = join(home, "bin", "gh")
  await Bun.write(
    gh,
    `#!/bin/sh
printf '%s\\n' "$1 $2" >> "$HOME/calls"
${githubIdentityShellFixture()}
${business}
printf '%s\\n' "ran $1 $2"`
  )
  await chmod(gh, 0o755)
  return home
}

const skipped = { code: GH_CALL_LIMIT_EXIT_CODE, out: "", err: "" }

test("an identity watchdog timeout and a gateway timeout pause later CLI operations across processes", async () => {
  const identity = `if (url.pathname === "/user") {
    if (existsSync(process.env.HOME + "/gateway-timeout")) return new Response(null, { status: 504 })
    await new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("fixture deadline missed")), 30_000)
      init.signal.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal.reason) }, { once: true })
    })
  }`
  const home = await fixtureHome(0, "", identity)
  const check = [process.execPath, cli, "gh", "--identity"]
  const first = await run(check, home)
  expect(first.code).toBe(1)
  expect(first.out).toBe("")
  expect(first.err).toMatch(/GitHub identity verification is unavailable.*timed out/)
  await Bun.write(join(home, "gateway-timeout"), "")
  expect(await run(check, home)).toEqual(skipped)
  const calls = await Bun.file(join(home, "calls")).text()
  expect(calls.match(/http GET \/user/g)).toHaveLength(2)
  expect(await run([process.execPath, cli, "gh", "issue", "list"], home)).toEqual(skipped)
  expect(await Bun.file(join(home, "calls")).text()).toBe(calls)
}, 25_000)

test("a fork resolves its configured upstream default branch during a GitHub incident", async () => {
  const home = await fixtureHome(0)
  for (const args of [
    ["init", "-b", "main"],
    ["remote", "add", "origin", "https://github.com/fixture/fork.git"],
    ["remote", "add", "upstream", "https://github.com/fixture/parent.git"],
    ["symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/release"],
  ]) {
    const result = await run(["git", ...args], home)
    expect(result.code, result.err).toBe(0)
  }
  recordGhIncident("HTTP 429", true)
  const module = JSON.stringify(join(import.meta.dir, "utils/git-utils.ts"))
  const resolve = `import { getDefaultBranch } from ${module}; console.log(await getDefaultBranch(process.cwd()))`
  expect(await run([process.execPath, "-e", resolve], home)).toEqual({
    code: 0,
    out: "release\n",
    err: "",
  })
  expect(await Bun.file(join(home, "calls")).exists()).toBe(false)
})

test("a CLI failure and a shell failure pause GitHub across processes while local work continues", async () => {
  const home = await fixtureHome(
    0,
    `case "$1" in
    issue|repo) printf '%s\\n' 'gh: Bad Gateway (HTTP 502)' >&2; exit 1 ;;
  esac`
  )
  const shell = [
    "/bin/bash",
    "--noprofile",
    "--norc",
    "-c",
    'source "$1"; gh repo view',
    "test",
    shim,
  ]
  expect(await run([process.execPath, cli, "gh", "issue", "list"], home)).toEqual({
    code: 1,
    out: "",
    err: "gh: Bad Gateway (HTTP 502)\n",
  })
  expect(await run(shell, home)).toEqual(skipped)
  const calls = await Bun.file(join(home, "calls")).text()
  expect(await run([process.execPath, cli, "gh", "--identity"], home)).toEqual(skipped)
  expect(await run(shell, home)).toEqual(skipped)
  const local = await run(
    [process.execPath, cli, "issue", "cache-bust", "--repo", "fixture/repo"],
    home
  )
  expect(local.code, local.err).toBe(0)
  expect(local.out).toContain("Cache cleared for fixture/repo")
  expect(await Bun.file(join(home, "calls")).text()).toBe(calls)
})

test("a chained shell function reports 429 to the same limiter and keeps its shell state", async () => {
  const home = await fixtureHome(0)
  const script = `gh() { observed=1; printf '%s\\n' 'gh: Too Many Requests (HTTP 429)' >&2; return 1; }
    source "$1"; code=0; gh repo view || code=$?
    [[ $observed == 1 && $code == 75 ]] || exit 1
    gh repo view`
  expect(
    await run(["/bin/bash", "--noprofile", "--norc", "-c", script, "test", shim], home)
  ).toEqual(skipped)
  expect(await run([process.execPath, cli, "gh", "issue", "list"], home)).toEqual(skipped)
})

test("an incident during replay keeps the mutation pending for recovery in a new process", async () => {
  const home = await fixtureHome(
    0,
    `if [ "$1 $2" = "issue close" ] && [ ! -f "$HOME/incident-seen" ]; then
    touch "$HOME/incident-seen"
    printf '%s\\n' 'gh: Gone (HTTP 410)' >&2
    exit 1
  fi`
  )
  const replay = `import { IssueStore, replayPendingMutations } from ${JSON.stringify(join(import.meta.dir, "issue-store.ts"))}
    const store = new IssueStore(process.env.HOME + "/issues.db")
    const repo = "fixture/repo"
    if (process.argv.at(-1) === "first") store.queueMutation(repo, { type: "close", number: 1 })
    if (process.argv.at(-1) === "recovered") { const now = Date.now() + 60_001; Date.now = () => now }
    const result = await replayPendingMutations(repo, process.cwd(), store)
    console.log(JSON.stringify({ result, attempts: store.getPendingMutations(repo).map(row => row.attempts) }))
    store.close()`
  for (const step of ["first", "paused", "recovered"]) {
    const observed = await run([process.execPath, "-e", replay, step], home)
    expect(observed.code, observed.err).toBe(0)
    expect(observed.err).toBe("")
    expect(JSON.parse(observed.out)).toEqual({
      result: { failed: 0, replayed: step === "recovered" ? 1 : 0, discarded: 0 },
      attempts: step === "recovered" ? [] : [0],
    })
  }
  const issues = (await Bun.file(join(home, "calls")).text())
    .split("\n")
    .filter((line) => line.startsWith("issue "))
  expect(issues).toEqual(["issue close", "issue close"])
})

test("a chained API response supplies its retry deadline even with an empty error stream", async () => {
  const script = `gh() { printf 'HTTP/2 429 Too Many Requests\\r\\nRetry-After: 180\\r\\n\\r\\n{}'; return 1; }
    source "$1"; gh api -i user`
  const zsh = Bun.which("zsh")
  const shells = [["/bin/bash", "--noprofile", "--norc"]]
  if (zsh) shells.push([zsh, "-f"])
  for (const shell of shells) {
    const home = await fixtureHome(0)
    expect(await run([...shell, "-c", script, "test", shim], home)).toEqual(skipped)
    const stats = await run(
      [
        process.execPath,
        "-e",
        `import { getGhCallWindowStats } from ${JSON.stringify(modulePath)}; console.log(JSON.stringify(getGhCallWindowStats()))`,
      ],
      home
    )
    expect(JSON.parse(stats.out).incident.retryAt).toBeGreaterThan(Date.now() + 170_000)
  }
})

test("identity probes, the gh wrapper and shell shim share the same budget", async () => {
  const home = await fixtureHome(94)
  expect(await run([process.execPath, cli, "gh", "issue", "list"], home)).toEqual({
    code: 0,
    out: "ran issue list\n",
    err: "",
  })
  const shell = [
    "/bin/bash",
    "--noprofile",
    "--norc",
    "-c",
    'source "$1"; gh repo view',
    "test",
    shim,
  ]
  expect(await run(shell, home)).toEqual({ code: 0, out: "ran repo view\n", err: "" })
  expect(await run(shell, home)).toEqual(skipped)
  expect(await run([process.execPath, cli, "gh", "issue", "close", "1"], home)).toEqual(skipped)
  const sync = await run([process.execPath, cli, "issue", "sync", "fixture/repo", "--force"], home)
  expect(sync).toMatchObject({ code: GH_CALL_LIMIT_EXIT_CODE, out: "" })
  expect(sync.err).toMatch(
    /^swiz issue stopped before finishing: .*100 GitHub calls per minute is used up\. Retry in \d+s\.\n$/
  )
  const local = await run(
    [process.execPath, cli, "issue", "cache-bust", "--repo", "fixture/repo"],
    home
  )
  expect(local.code, local.err).toBe(0)
  expect(local.out).toContain("Cache cleared for fixture/repo")
  expect((await Bun.file(join(home, "calls")).text()).trim().split("\n")).toEqual([
    "auth status",
    "auth token",
    "http GET /user",
    "http GET /user/emails",
    "issue list",
    "repo view",
  ])
})

test("hitting the limit during identity lookup aborts the mutation quietly", async () => {
  const home = await fixtureHome(97)
  expect(await run([process.execPath, cli, "gh", "issue", "close", "1"], home)).toEqual(skipped)
  expect((await Bun.file(join(home, "calls")).text()).trim().split("\n")).toEqual([
    "auth status",
    "auth token",
    "http GET /user",
  ])
})

test("a throttle defers a hook without caching an empty daemon response", async () => {
  const run = () => {
    throw new GhCallLimitReached()
  }
  const checked = await runSwizHook({ name: "check", event: "preToolUse", run }, {}, {})
  expect(checked).toEqual({})
  expect(await runSwizHook({ name: "check", event: "stop", run }, {}, {})).toEqual({})
  let throttled = true
  const cache = new GhQueryCache(async () => (throttled ? run() : ["fresh"]))
  await expect(cache.get(["issue", "list"], "/repo")).rejects.toBeInstanceOf(GhCallLimitReached)
  expect(cache.size).toBe(0)
  throttled = false
  expect(await cache.get(["issue", "list"], "/repo")).toEqual({ hit: false, value: ["fresh"] })
})

test.each([
  new GithubConnectionError("GitHub connection failed"),
  new GithubTimeoutError("GitHub request timed out"),
  new GithubIdentityTimeout(true),
  new GhCallLimitReached(),
])("GitHub incidents fail open across hook events: %s", async (error) => {
  for (const event of ["preToolUse", "postToolUse", "stop", "prePush"]) {
    const output = await runSwizHook(
      {
        name: "incident-fixture",
        event,
        githubCooldownReason: () => "GitHub verification is deferred.",
        run() {
          throw error
        },
      },
      {},
      {}
    )
    expect(output).not.toHaveProperty("decision", "block")
    expect(output).not.toHaveProperty("hookSpecificOutput.permissionDecision", "deny")
    if (event === "preToolUse" || event === "postToolUse")
      expect(output).toHaveProperty(
        "hookSpecificOutput.additionalContext",
        "GitHub verification is deferred."
      )
  }
})

test.each([
  new Error("The configured account does not match"),
  new GithubIdentityTimeout(false),
  new DOMException("Caller cancelled verification", "AbortError"),
])("non-incident failures retain their original outcome: %s", async (error) => {
  await expect(
    runSwizHook(
      {
        name: "identity-fixture",
        event: "preToolUse",
        run() {
          throw error
        },
      },
      {},
      {}
    )
  ).rejects.toBe(error)
})

test("the first failed REST lookup cannot become a missing-data denial", async () => {
  const output = await runSwizHook(
    {
      name: "rest-fixture",
      event: "preToolUse",
      run() {
        observeGhResult({ exitCode: 1, stdout: "", stderr: "HTTP 503: Service Unavailable" })
        return preToolUseDeny("No matching pull request was found.")
      },
    },
    {},
    {}
  )
  expect(output).toEqual({})
})

test("an optional REST outage preserves the enclosing local denial", async () => {
  const denial = preToolUseDeny("The local worktree is dirty.")
  const output = await runSwizHook(
    {
      name: "local-check-fixture",
      event: "preToolUse",
      async run() {
        expect(
          await optionalGithubCheck(async () => {
            observeGhResult({ exitCode: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" })
            return []
          })
        ).toBe(deferredGithubCheck)
        return denial
      },
    },
    {},
    {}
  )
  expect(output).toEqual(denial)
})

test("successful writes keep their outcome when they exhaust the upstream quota", async () => {
  const response = { systemMessage: "The issue was updated." }
  expect(
    await runSwizHook(
      {
        name: "write-fixture",
        event: "postToolUse",
        run() {
          observeGhResult(
            { exitCode: 0, stderr: "", stdout: "HTTP/2 200 OK\nX-RateLimit-Remaining: 0\n\n{}" },
            true
          )
          return response
        },
      },
      {},
      {}
    )
  ).toEqual(response)
  expect(reserveGhCall).toThrow(GhCallLimitReached)
})

test("local credential lookups can use remaining slots during an API incident", () => {
  recordGhIncident("HTTP 503", true)
  expect(reserveGhCall).toThrow(GhCallLimitReached)
  for (let count = 0; count < 100; count++) reserveGhCall({ allowDuringIncident: true })
  expect(() => reserveGhCall({ allowDuringIncident: true })).toThrow(GhCallLimitReached)
})

test("the gh watchdog defers a hook instead of denying on an empty response", async () => {
  const home = await fixtureHome(0, 'if [ "$1" = "api" ]; then exec sleep 20; fi')
  const script = `
    import { gh } from ${JSON.stringify(join(import.meta.dir, "git-helpers.ts"))}
    import { observeGhRateLimitHeaders } from ${JSON.stringify(join(import.meta.dir, "gh-rate-limit.ts"))}
    import { preToolUseDeny, runSwizHook } from ${JSON.stringify(join(import.meta.dir, "SwizHook.ts"))}
    observeGhRateLimitHeaders({ "x-ratelimit-remaining": "100", "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 60) })
    const output = await runSwizHook({
      name: "watchdog-fixture", event: "preToolUse",
      async run() {
        await gh(["api", "repos/fixture/repo/pulls"], process.cwd())
        return preToolUseDeny("No matching pull request was found.")
      }
    }, {}, {})
    process.stdout.write(JSON.stringify(output))`
  expect(await run([process.execPath, "-e", script], home)).toEqual({
    code: 0,
    out: "{}",
    err: "",
  })
}, 15_000)

test("replay resumes the remaining close after the comment uses the last slot", async () => {
  const home = await fixtureHome(95)
  const repo = "fixture/repo"
  const replay = `import { IssueStore, replayPendingMutations } from ${JSON.stringify(join(import.meta.dir, "issue-store.ts"))}
    const store = new IssueStore(process.env.HOME + "/issues.db")
    const repo = ${JSON.stringify(repo)}
    if (process.argv.at(-1) === "first") store.queueMutation(repo, { type: "resolve", number: 1, body: "fixed" })
    else { const next = Date.now() + 60_001; Date.now = () => next }
    const result = await replayPendingMutations(repo, process.cwd(), store)
    const pending = store.getPendingMutations(repo).map(row => [JSON.parse(row.mutation).type, row.attempts])
    process.stdout.write(JSON.stringify({ result, pending }))
    store.close()`
  const first = await run([process.execPath, "-e", replay, "first"], home)
  expect(first.code, first.err).toBe(0)
  expect(first.err).toBe("")
  expect(JSON.parse(first.out)).toEqual({
    result: { failed: 0, replayed: 0, discarded: 0 },
    pending: [["close", 0]],
  })
  const next = await run([process.execPath, "-e", replay, "next"], home)
  expect(next.code, next.err).toBe(0)
  expect(JSON.parse(next.out)).toEqual({
    result: { failed: 0, replayed: 1, discarded: 0 },
    pending: [],
  })
  const issues = (await Bun.file(join(home, "calls")).text())
    .split("\n")
    .filter((line) => line.startsWith("issue "))
  expect(issues).toEqual(["issue comment", "issue close"])
})
