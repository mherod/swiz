import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { chmod, mkdir } from "node:fs/promises"
import { join } from "node:path"
import pretool from "../hooks/pretooluse-github-identity.ts"
import { getGhCallWindowStats, recordGhIncident, reserveGhCall } from "./gh-call-window.ts"
import { resetGhRateLimitStateForTests } from "./gh-rate-limit.ts"
import {
  configuredFetchOrigin,
  configuredOriginAccount,
  exactFetchEntry,
} from "./github-fetch-origin.ts"
import { fetchProcessContext } from "./github-fetch-process.ts"
import { githubCredentialHelper } from "./github-identity.ts"
import { runSwizHook } from "./SwizHook.ts"
import { hookOutputSchema } from "./schemas.ts"
import { installGithubFetchFixture } from "./utils/github-auth-fixture.ts"
import { makeTempGitRepo, useTempDir } from "./utils/test-utils.ts"

const temp = useTempDir("swiz-fetch-origin-")
const origin = "https://github.com/org/fixture.git"
const pin = `credential.${origin}.username`
const email = "fixture@example.test"
const login = "work-user"
const token = "synthetic-work-credential"
const oldEnv = {
  GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
}
let cwd: string
let restoreFetch: (() => void) | undefined

async function git(...args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  expect(code, err).toBe(0)
  return out.trim()
}

function saveToken(value: string) {
  return Bun.write(
    join(cwd, "hosts.yml"),
    JSON.stringify({
      "github.com": {
        user: "other",
        users: {
          [login]: { oauth_token: value },
          other: { oauth_token: "synthetic-other" },
        },
      },
    })
  )
}

beforeEach(async () => {
  cwd = await makeTempGitRepo(temp, { seedCommits: 0 })
  process.env.GH_CONFIG_DIR = cwd
  process.env.GIT_COMMITTER_EMAIL = email
  await git("remote", "add", "origin", origin)
  await git("config", "credential.https://github.com.helper", "")
  await git("config", "--add", "credential.https://github.com.helper", githubCredentialHelper())
  await git("config", pin, login)
  await saveToken(token)
})

afterEach(() => {
  restoreFetch?.()
  restoreFetch = undefined
  resetGhRateLimitStateForTests()
  for (const [name, value] of Object.entries(oldEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

const result = async (command = "git fetch origin") =>
  hookOutputSchema.parse(
    await runSwizHook(
      pretool,
      {
        cwd,
        tool_name: "Bash",
        tool_input: { command },
      },
      {}
    )
  ).hookSpecificOutput

function timeout(): never {
  throw Object.assign(new Error("GitHub API request timed out"), { code: "ETIMEDOUT" })
}

function api(respond: (url: URL) => Response | never) {
  restoreFetch = installGithubFetchFixture(undefined, undefined, (url, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`)
    return respond(url)
  })
}

test("the literal fetch uses only its named saved credential after an API timeout", async () => {
  let requests = 0
  api(() => {
    requests++
    return timeout()
  })
  recordGhIncident("previous transient failure", false)
  const check = await result()
  expect(check?.permissionDecision).toBe("allow")
  expect(JSON.stringify(check)).toContain(login)
  expect(JSON.stringify(check)).not.toContain(token)
  expect(getGhCallWindowStats().incident?.reason).toBe("GitHub identity verification timeout")
  expect((await result())?.permissionDecision).toBe("allow")
  const selected = await configuredOriginAccount({ cwd }, origin, "credential", {
    host: "github.com",
    username: login,
    path: "org/fixture.git",
  })
  expect(selected).toEqual({ login, token, timedOut: true })
  expect(requests).toBe(1)
  await expect(
    configuredOriginAccount({ cwd }, origin, "credential", {
      host: "github.com",
      username: "other",
    })
  ).rejects.toThrow("different host, path or username")
  await expect(
    configuredOriginAccount({ cwd }, origin, "credential", {
      host: "github.com",
      path: "other/private.git",
    })
  ).rejects.toThrow("different host, path or username")
  await saveToken("synthetic-rotation")
  await expect(
    configuredOriginAccount({ cwd }, origin, "credential", { host: "github.com" })
  ).rejects.toThrow("changed")
  expect((await result("git push origin main"))?.permissionDecision).toBe("allow")
})

test("an explicit fetch account needs verified access to the exact repository", async () => {
  const seen: string[] = []
  process.env.GIT_COMMITTER_EMAIL = "2+other@users.noreply.github.com"
  api((url) => {
    seen.push(url.pathname)
    if (url.pathname === "/user") return Response.json({ login, id: 7 })
    return Response.json({
      full_name: "org/fixture",
      owner: { login: "org", type: "Organization" },
      permissions: { pull: true },
    })
  })
  expect((await configuredOriginAccount({ cwd }, origin, "native"))?.timedOut).toBe(false)
  expect(seen).toEqual(["/user", "/repos/org/fixture"])
})

test.each([401, 403, 404])("HTTP %i never authorizes a named fetch", async (status) => {
  api(() => Response.json({ message: "Request rejected" }, { status }))
  expect((await result())?.permissionDecision).toBe("deny")
})

test("HTTP 503 defers the hook without authorizing a credential", async () => {
  api(() => Response.json({ message: "Service unavailable" }, { status: 503 }))
  await expect(configuredOriginAccount({ cwd }, origin, "native")).rejects.toThrow("HTTP 503")
  expect((await result())?.permissionDecision).toBe("allow")
})

test("a wrong login, substituted repository or denied permission cannot authorize a fetch", async () => {
  for (const negative of ["login", "repository", "denied", "hidden"]) {
    api((url) => {
      if (url.pathname === "/user")
        return Response.json({ id: 7, login: negative === "login" ? "other" : login })
      if (url.pathname === "/repos/org/fixture") {
        if (negative === "hidden") return new Response("", { status: 404 })
        return Response.json({
          full_name: negative === "repository" ? "org/other" : "org/fixture",
          owner: { login: "org" },
          permissions: { pull: negative !== "denied" },
        })
      }
      return timeout()
    })
    expect((await result())?.permissionDecision).toBe("deny")
    restoreFetch?.()
  }
})

test("a missing scoped account cannot fall back to the commit email before REST", async () => {
  api(() => {
    throw new Error("Unexpected REST call")
  })
  await git("config", pin, "missing")
  expect((await result())?.permissionDecisionReason).toContain("saved GitHub credential")
  process.env.GIT_COMMITTER_EMAIL = `12+${login}@users.noreply.github.com`
  expect((await result())?.permissionDecisionReason).toContain("saved GitHub credential")
  expect(getGhCallWindowStats().used).toBe(0)
})

test("Git defaults and a noreply email cannot pin fetch to an unauthorized account", async () => {
  await git("config", "--unset", pin)
  await git("config", "credential.username", "other")
  expect(await configuredOriginAccount({ cwd }, origin, "native")).toBeUndefined()
  process.env.GIT_COMMITTER_EMAIL = "42+other@users.noreply.github.com"
  expect(await configuredOriginAccount({ cwd }, origin, "native")).toBeUndefined()
  await git("config", "--unset", "credential.username")
  const checked: string[] = []
  restoreFetch = installGithubFetchFixture(login, email, (url, init) => {
    const bearer = new Headers(init?.headers).get("authorization")
    const user = bearer === `Bearer ${token}` ? login : "other"
    if (url.pathname === "/user") return Response.json({ login: user, id: user === login ? 1 : 2 })
    if (url.pathname !== "/repos/org/fixture") throw new Error("Unexpected endpoint")
    checked.push(user)
    return user === login ? undefined : new Response("", { status: 404 })
  })
  expect((await result())?.permissionDecision).not.toBe("deny")
  expect(checked.sort()).toEqual(["other", login])
})

test("the global budget defers the hook without authorizing transport credentials", async () => {
  api(timeout)
  for (let i = 0; i < 100; i++) reserveGhCall()
  expect((await result())?.permissionDecision).toBe("allow")
  await expect(configuredOriginAccount({ cwd }, origin, "native")).rejects.toThrow("call limit")
  expect(getGhCallWindowStats().used).toBe(100)
})

test("a launcher credential digest alone does not turn an account denial into a timeout", async () => {
  api(() => new Response("", { status: 403 }))
  const digest = new Bun.CryptoHasher("sha256").update(token).digest("hex")
  await expect(
    configuredOriginAccount(
      { cwd },
      origin,
      "credential",
      { host: "github.com", username: login },
      { login, digest }
    )
  ).rejects.toThrow("did not verify")
})

test("a receipt expires and cannot outlive a new upstream denial", async () => {
  const start = Date.now()
  using clock = spyOn(Date, "now").mockReturnValue(start)
  api(timeout)
  expect((await result())?.permissionDecision).toBe("allow")
  restoreFetch?.()
  api(() => new Response("", { status: 401 }))
  clock.mockReturnValue(start + 60_000)
  await expect(
    configuredOriginAccount({ cwd }, origin, "credential", { host: "github.com" })
  ).rejects.toThrow("did not verify")
})

test("an authorization override or rewritten origin cannot qualify", async () => {
  await git("config", "http.extraHeader", "Authorization: synthetic")
  await git("config", "--add", "http.extraHeader", "X-Example: ordinary")
  await expect(configuredOriginAccount({ cwd }, origin, "native")).rejects.toThrow(
    "authorization header"
  )
  await git("config", "url.https://github.com/other/.insteadOf", "https://github.com/org/")
  expect(await configuredFetchOrigin({ cwd })).toBeUndefined()
})

test("additional origin helpers cannot supply a different credential, while unrelated helpers are ignored", async () => {
  await git("config", "credential.https://elsewhere.invalid.helper", "other")
  api(timeout)
  expect((await configuredOriginAccount({ cwd }, origin, "native"))?.timedOut).toBe(true)
  await git("config", `credential.${origin}.helper`, "other")
  await git("config", "--add", `credential.${origin}.helper`, githubCredentialHelper())
  expect(await configuredOriginAccount({ cwd }, origin, "native")).toBeUndefined()
})

test("the named local keyring lookup uses a budget slot during its own fetch timeout only", async () => {
  const bin = join(cwd, "bin"),
    executable = join(bin, "gh")
  await mkdir(bin)
  await Bun.write(
    join(cwd, "hosts.yml"),
    JSON.stringify({ "github.com": { users: { [login]: {} } } })
  )
  await Bun.write(
    executable,
    `#!/bin/sh\n[ "$*" = "auth token --hostname github.com --user ${login}" ] || exit 1\nprintf '%s\\n' '${token}'\n`
  )
  await chmod(executable, 0o755)
  const options = { cwd, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }
  api(timeout)
  recordGhIncident("previous transient", false)
  expect((await configuredOriginAccount(options, origin, "native"))?.timedOut).toBe(true)
  expect(getGhCallWindowStats().used).toBe(2)
  const fields = { host: "github.com", username: login }
  expect((await configuredOriginAccount(options, origin, "credential", fields))?.token).toBe(token)
  expect(getGhCallWindowStats().used).toBe(3)
  recordGhIncident("HTTP 429", true)
  await expect(configuredOriginAccount(options, origin, "credential", fields)).rejects.toThrow(
    "call limit"
  )
  expect(getGhCallWindowStats().used).toBe(3)
})

test("only the plain fetch and the installed normal launcher select this path", () => {
  const home = "/fixture-home"
  const launcher = join(home, ".codex/skills/scripts/github-delivery.sh")
  expect(exactFetchEntry("git fetch origin", home)).toBe("native")
  expect(exactFetchEntry(`sh '${launcher}' git fetch origin`, home)).toBe("launcher")
  for (const cmd of [
    "git fetch --prune origin",
    "git fetch other",
    "git pull origin",
    "git push origin",
    "git -c x=y fetch origin",
    "git fetch origin && git push origin main",
    "GH_HOST=host git fetch origin",
    `sh '${launcher}' git --offline fetch origin`,
    "sh /tmp/github-delivery.sh git fetch origin",
  ])
    expect(exactFetchEntry(cmd, home)).toBeUndefined()
})

test("the helper checks the live fetch and exact launcher guard ancestry", async () => {
  const home = "/fixture-home",
    digest = "a".repeat(64)
  const remote = `/usr/lib/git-core/git-remote-https origin ${origin}`
  const guard = `/bin/bun ${home}/.codex/skills/scripts/git-credential-for-account.mjs --configured-fetch /usr/bin/git ${origin} ${login} ${digest} 0 get`
  const inspect = (chain: [string, string][]) =>
    fetchProcessContext(
      origin,
      0,
      async (pid) => {
        const pair = chain[pid]
        return pair ? { ppid: pid + 1, executable: pair[0], command: pair[1] } : undefined
      },
      home
    )
  expect(
    await inspect([
      ["git-remote-http", remote],
      ["git", "git fetch origin"],
    ])
  ).toEqual({})
  expect(
    await inspect([
      ["git-remote-http", remote],
      ["git", `/usr/lib/git-core/git remote-https origin ${origin}`],
      ["git", "git fetch origin"],
    ])
  ).toEqual({})
  expect(
    await inspect([
      ["git", "git credential fill"],
      ["bun", guard],
      ["git-remote-http", remote],
      ["git", "git fetch origin"],
    ])
  ).toEqual({ guard: { login, digest } })
  for (const command of [
    "git push origin",
    "git fetch --prune origin",
    "git ls-remote origin",
    "git fetch other",
  ])
    expect(
      await inspect([
        ["git-remote-http", remote],
        ["git", command],
      ])
    ).toBeUndefined()
  expect(await inspect([["git", "git credential fill"]])).toBeUndefined()
  expect(
    await inspect([
      ["git", "git credential fill"],
      ["bun", guard.replace("org/fixture", "org/other")],
      ["git-remote-http", remote],
      ["git", "git fetch origin"],
    ])
  ).toBeUndefined()
  expect(
    await inspect([
      ["git-remote-http", remote],
      ["sh", "git fetch origin"],
    ])
  ).toBeUndefined()
})
