import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmod, mkdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import {
  GhCallLimitReached,
  getGhCallWindowStats,
  recordGhIncident,
  reserveGhCall,
  setGhCallWindowForTests,
} from "./gh-call-window.ts"
import { githubCredential } from "./github-credential.ts"
import { githubCredentialHelper, githubIdentities } from "./github-identity.ts"
import { installGithubFetchFixture } from "./utils/github-auth-fixture.ts"
import { makeTempGitRepo, useTempDir } from "./utils/test-utils.ts"

const temp = useTempDir("swiz-git-credentials-")
const origin = "https://github.com/org/example.git"
const pin = `credential.${origin}.username`
const login = "work-user"
const token = "fixture-saved-token"
const email = "person@example.test"
const original = process.cwd()
const environment = { ...process.env }
let cwd: string
let restore: (() => void) | undefined

async function git(...args: string[]) {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" })
  expect(await p.exited, await new Response(p.stderr).text()).toBe(0)
}

function accounts(users: Record<string, { oauth_token?: string }>, active = login) {
  return Bun.write(
    join(cwd, "hosts.yml"),
    JSON.stringify({ "github.com": { user: active, users } })
  )
}

function get(username?: string) {
  const fields = ["protocol=https", "host=github.com"]
  if (username) fields.push(`username=${username}`)
  return githubCredential("get", `${fields.join("\n")}\n\n`)
}

beforeEach(async () => {
  cwd = await makeTempGitRepo(temp, { seedCommits: 0 })
  process.chdir(cwd)
  Object.assign(process.env, {
    GH_CONFIG_DIR: cwd,
    GIT_COMMITTER_EMAIL: email,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    PATH: `${cwd}:${environment.PATH}`,
  })
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GIT_EXEC_PATH"]) delete process.env[name]
  setGhCallWindowForTests(":memory:")
  githubIdentities.clear()
  await git("remote", "add", "origin", origin)
  await git("config", pin, login)
  await accounts({ [login]: { oauth_token: token } })
  const gh = join(cwd, "gh")
  await Bun.write(
    gh,
    `#!/bin/sh
case "$*" in
  "auth token --hostname github.com --user work-user") printf '%s\\n' 'fixture-saved-token' ;;
  "auth git-credential get") cat >/dev/null; printf 'username=work-user\\npassword=fixture-saved-token\\n\\n' ;;
  *) exit 1 ;;
esac
`
  )
  await chmod(gh, 0o755)
})

afterEach(() => {
  restore?.()
  restore = undefined
  githubIdentities.clear()
  setGhCallWindowForTests()
  process.chdir(original)
  for (const name of [
    "GH_CONFIG_DIR",
    "GIT_COMMITTER_EMAIL",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "PATH",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GIT_EXEC_PATH",
  ]) {
    if (environment[name] === undefined) delete process.env[name]
    else process.env[name] = environment[name]
  }
})

test("a managed proxy denial never releases a saved credential or advances to another account", async () => {
  await accounts({ [login]: { oauth_token: token }, second: { oauth_token: "fixture-second" } })
  const calls: string[] = []
  restore = installGithubFetchFixture(login, email, (url) => {
    calls.push(url.pathname)
    return new Response("private rejection", {
      status: 403,
      headers: { "x-proxy-error": "blocked-by-policy" },
    })
  })
  await expect(get(login)).rejects.toThrow("Network policy")
  expect(calls).toEqual(["/user"])
  expect(getGhCallWindowStats().incident).toBeUndefined()
})

test("Git can use its named saved credential during a connection cooldown", async () => {
  process.env.GIT_COMMITTER_EMAIL = "42+other@users.noreply.github.com"
  recordGhIncident("GitHub connection failure", true)
  expect(await get(login)).toBe(`username=${login}\npassword=${token}\n\n`)
  await expect(get("other-user")).rejects.toThrow(/conflict|different|same/i)
})

test("an account-specific local keychain lookup still counts against the call budget", async () => {
  await accounts({ [login]: {} })
  recordGhIncident("GitHub connection failure", true)
  expect(await get(login)).toContain(`password=${token}`)
  expect(getGhCallWindowStats().used).toBeGreaterThan(0)
})

test("an unpinned checkout can use the configured Git credential provider", async () => {
  await git("config", "--unset", pin)
  recordGhIncident("GitHub connection failure", true)
  expect(await get()).toBe(`username=${login}\npassword=${token}\n\n`)
})

test("Git can continue to its next credential helper when gh is absent", async () => {
  await git("config", "--unset", pin)
  const bin = join(cwd, "git-only-bin")
  await mkdir(bin)
  await symlink(Bun.which("git")!, join(bin, "git"))
  process.env.PATH = bin
  recordGhIncident("GitHub connection failure", true)
  expect(await get()).toBe("")
})

test("a second configured remote can select its own saved account on the same host", async () => {
  const other = "https://github.com/team/second.git"
  await git("remote", "add", "upstream", other)
  await git("config", `credential.${other}.username`, "second")
  await accounts({ [login]: { oauth_token: token }, second: { oauth_token: "fixture-second" } })
  recordGhIncident("GitHub connection failure", true)
  expect(await get("second")).toBe("username=second\npassword=fixture-second\n\n")
  await expect(get("unknown")).rejects.toThrow(/conflict/)
})

const reply = `username=${login}\npassword=${token}\n\n`

function exhaustCalls() {
  for (let call = 0; call < 100; call++) reserveGhCall()
}

test.each(["pinned", "unpinned"])(
  "an exhausted call budget still returns the %s keychain login",
  async (setup) => {
    await accounts({ [login]: {} })
    if (setup === "unpinned") await git("config", "--unset", pin)
    const requests: string[] = []
    restore = installGithubFetchFixture(login, email, (url) => {
      requests.push(url.pathname)
      return undefined
    })
    exhaustCalls()
    expect(await get()).toBe(reply)
    expect(
      await githubCredential(
        "get",
        'protocol=https\nhost=github.com\npath=org/example.git\ncapability[]=authtype\nwwwauth[]=Basic realm="GitHub"\n\n'
      )
    ).toBe(reply)
    expect(requests).toEqual([])
    expect(reserveGhCall).toThrow(GhCallLimitReached)
    expect(getGhCallWindowStats().used).toBe(100)
  }
)

test("an exhausted call budget cannot select a conflicting login", async () => {
  await accounts({ [login]: {} })
  exhaustCalls()
  await expect(get("other-user")).rejects.toThrow(/conflict/)
})

// PROCESS_CONTRACT_TEST: swiz resets every other helper, so an empty reply leaves Git without a login.
test.each(["pinned", "unpinned"])(
  "Git gets the %s login through the installed helper with no calls left",
  async (setup) => {
    await accounts({ [login]: {} })
    if (setup === "unpinned") await git("config", "--unset", pin)
    await git("config", "credential.https://github.com.helper", "")
    await git("config", "--add", "credential.https://github.com.helper", githubCredentialHelper())
    await git("config", "credential.https://github.com.useHttpPath", "true")
    setGhCallWindowForTests(join(cwd, ".cache", "swiz", "gh-calls.db"))
    exhaustCalls()
    const proc = Bun.spawn(["git", "credential", "fill"], {
      cwd,
      env: { ...process.env, HOME: cwd, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" },
      stdin: new Blob(["protocol=https\nhost=github.com\npath=org/example.git\n\n"]),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect(stderr).toBe("")
    expect(code).toBe(0)
    expect(stdout).toContain(reply.trimEnd())
  }
)

test("a missing named credential leaves Git's next helper available", async () => {
  await accounts({ second: { oauth_token: "fixture-second" } }, "second")
  recordGhIncident("GitHub connection failure", true)
  expect(await get()).toBe("")
  expect(getGhCallWindowStats().used).toBe(0)
})

test("a different verified account cannot replace the URL-scoped login", async () => {
  await accounts({ second: { oauth_token: "fixture-second" } }, "second")
  restore = installGithubFetchFixture("second", email)
  expect(await get()).toBe("quit=true\n\n")
})

test("an unrelated host never receives a GitHub credential", async () => {
  expect(await githubCredential("get", "protocol=https\nhost=elsewhere.example\n\n")).toBe("")
  expect(getGhCallWindowStats().used).toBe(0)
})

test("the requested HTTPS path selects its scoped login on a second remote", async () => {
  const remote = "https://github.com/team/fork.git"
  await git("remote", "add", "fork", remote)
  await git("config", `credential.${remote}.username`, "second")
  await accounts({ [login]: { oauth_token: token }, second: { oauth_token: "fixture-second" } })
  const requests: string[] = []
  restore = installGithubFetchFixture("second", email, (url, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-second")
    requests.push(url.pathname)
    return undefined
  })
  const input = "protocol=https\nhost=github.com\npath=team/fork.git\n\n"
  expect(await githubCredential("get", input)).toBe("username=second\npassword=fixture-second\n\n")
  expect(requests).toEqual(["/user", "/repos/team/fork"])
  expect(await get()).toBe("quit=true\n\n")
})

test.each(["wrong login", "401", "403"])(
  "the requested account's %s holds even if another account times out",
  async (cause) => {
    await accounts({ [login]: { oauth_token: token }, second: { oauth_token: "fixture-second" } })
    const namedRequests: string[] = []
    restore = installGithubFetchFixture(login, email, async (url, init) => {
      if (new Headers(init?.headers).get("authorization") === `Bearer ${token}`) {
        namedRequests.push(url.pathname)
        return cause === "wrong login"
          ? Response.json({ login: "unexpected", id: 9 })
          : new Response("Rejected", { status: Number(cause) })
      }
      await Bun.sleep(25)
      throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })
    })
    await expect(get(login)).rejects.toThrow(
      `No verified pull access to github.com/org/example for ${login}.`
    )
    expect(namedRequests).toEqual(["/user"])
  }
)
