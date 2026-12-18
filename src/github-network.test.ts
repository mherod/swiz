import { afterEach, expect, spyOn, test } from "bun:test"
import pretool from "../hooks/pretooluse-github-identity.ts"
import { getGhCallWindowStats } from "./gh-call-window.ts"
import { resetGhRateLimitStateForTests } from "./gh-rate-limit.ts"
import { isGhRequestTimeout, isGithubTransientFailure, observeGhResult } from "./gh-response.ts"
import { deferredGithubCheck, optionalGithubCheck } from "./github-advisories.ts"
import { githubInvocations } from "./github-hook-identity.ts"
import { githubTlsOptions, requestGithub } from "./github-http.ts"
import { githubIdentities, verifyNamedFetchAccount } from "./github-identity.ts"
import { isGithubIncidentError } from "./github-incident.ts"
import { GithubNetworkError, ghNetworkError } from "./github-network.ts"
import { preToolUseDeny, runSwizHook } from "./SwizHook.ts"
import { installGithubFetchFixture } from "./utils/github-auth-fixture.ts"

const credentials = { host: "github.com", token: "fixture-credential" }
const account = {
  ...credentials,
  login: "fixture",
  email: "test@example.com",
  slug: "org/example",
}
let restoreFetch: (() => void) | undefined
afterEach(() => {
  restoreFetch?.()
  resetGhRateLimitStateForTests()
})

test("Git-launched macOS requests include system roots once and keep TLS verification enabled", () => {
  const runtime = { platform: "darwin" as const, env: {}, execArgv: [] }
  const roots = (source: string) =>
    source === "system" ? ["common", "managed"] : ["default", "common"]
  expect(githubTlsOptions(runtime, roots)).toEqual({
    rejectUnauthorized: true,
    ca: ["default", "common", "managed"],
  })
  expect(githubTlsOptions(runtime, () => ["same"])).toEqual({ rejectUnauthorized: true })
  expect(
    githubTlsOptions(runtime, () => {
      throw new Error("Keychain unavailable")
    })
  ).toEqual({
    rejectUnauthorized: true,
  })
})

test("explicit trust configuration and non-macOS processes retain Bun's certificate selection", () => {
  const runtime = { platform: "darwin" as const, env: {}, execArgv: [] }
  let reads = 0
  const roots = () => {
    reads++
    return ["unexpected"]
  }
  for (const env of [
    { SSL_CERT_FILE: "/managed.pem" },
    { SSL_CERT_DIR: "/managed" },
    { NODE_EXTRA_CA_CERTS: "/extra.pem" },
    { NODE_USE_SYSTEM_CA: "0" },
    { NODE_OPTIONS: "--use-bundled-ca" },
    { BUN_OPTIONS: "--use-openssl-ca" },
  ])
    expect(githubTlsOptions({ ...runtime, env }, roots)).toEqual({ rejectUnauthorized: true })
  for (const flag of ["--use-system-ca", "--use-openssl-ca", "--use-bundled-ca"])
    expect(githubTlsOptions({ ...runtime, execArgv: [flag] }, roots)).toEqual({
      rejectUnauthorized: true,
    })
  expect(githubTlsOptions({ ...runtime, platform: "linux" }, roots)).toEqual({
    rejectUnauthorized: true,
  })
  expect(reads).toBe(0)
})

test.each([
  ["policy", { code: "ERR_PROXY_TUNNEL", status: 403 }],
  ["authentication", { code: "ERR_PROXY_TUNNEL", status: 407 }],
  ["proxy", { code: "ERR_PROXY_TUNNEL", status: 502 }],
  ["tls", { code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" }],
  ["tls", { cause: Object.assign(new Error("private"), { code: "SELF_SIGNED_CERT_IN_CHAIN" }) }],
] as const)("a %s failure stays local without triggering outage recovery", async (kind, fields) => {
  let attempts = 0
  restoreFetch = installGithubFetchFixture(undefined, undefined, () => {
    if (++attempts === 3) return Response.json({ ok: true })
    throw Object.assign(new Error("private proxy details"), fields)
  })
  for (let i = 0; i < 2; i++) {
    const error = await requestGithub(credentials, "user").catch((reason: Error) => reason)
    expect(error).toBeInstanceOf(GithubNetworkError)
    expect(error).toMatchObject({ kind })
    expect(isGithubIncidentError(error)).toBe(false)
    expect(String(error)).not.toContain("private")
  }
  expect(getGhCallWindowStats()).toMatchObject({ used: 2, remaining: 98 })
  expect((await requestGithub(credentials, "user")).response.status).toBe(200)
  expect(attempts).toBe(3)
})

test("a proxy refusal takes priority over apparent quota and prevents credential fallback", async () => {
  const requests: string[] = []
  restoreFetch = installGithubFetchFixture(undefined, undefined, (url) => {
    requests.push(url.pathname)
    if (url.pathname === "/repos/org/example")
      return Response.json(
        { message: "rate limit exceeded" },
        {
          status: 403,
          headers: {
            "X-Proxy-Error": "blocked-by-method-policy",
            "Retry-After": "120",
            "X-RateLimit-Remaining": "0",
          },
        }
      )
    return undefined
  })
  await expect(verifyNamedFetchAccount(account, { cwd: import.meta.dir })).rejects.toThrow(
    GithubNetworkError
  )
  expect(requests).toEqual(["/user", "/repos/org/example"])
  expect(getGhCallWindowStats().incident).toBeUndefined()
  expect((await requestGithub(credentials, "user")).response.status).toBe(200)
})

test.each([
  ['Get "https://api.github.com/user": proxyconnect tcp: dial tcp: i/o timeout', ""],
  [
    'Get "https://api.github.com/user": tls: failed to verify certificate: x509: certificate signed by unknown authority',
    "",
  ],
  ["gh: Proxy Authentication Required (HTTP 407)", ""],
  [
    "gh: HTTP 403: rate limit exceeded",
    "HTTP/2 403\r\nX-Proxy-Error: blocked-by-policy\r\nRetry-After: 90\r\n\r\n{}",
  ],
])("recognizes failed gh transports without treating them as timeouts: %s", (stderr, stdout) => {
  const result = { exitCode: 1, stdout, stderr }
  expect(isGhRequestTimeout(result)).toBe(false)
  expect(isGithubTransientFailure(result, true)).toBe(false)
  expect(() => observeGhResult(result, true)).toThrow(GithubNetworkError)
  expect(getGhCallWindowStats().incident).toBeUndefined()
})

test("only proxy connection interruptions permit another scheduled CI poll", () => {
  expect(ghNetworkError("proxyconnect tcp: dial tcp: i/o timeout")?.retryable).toBe(true)
  expect(ghNetworkError("CONNECT tunnel failed, response 403")?.kind).toBe("policy")
  expect(ghNetworkError("CONNECT tunnel failed, response 407")?.kind).toBe("authentication")
  expect(ghNetworkError("proxyconnect tcp: tls: failed to verify certificate")?.kind).toBe("tls")
  expect(ghNetworkError("gh: HTTP 403: Forbidden")).toBeUndefined()
})

test("successful content and GitHub permission errors cannot impersonate a proxy", () => {
  const body = "HTTP/2 403\r\nX-Proxy-Error: blocked-by-policy\r\n\r\nproxyconnect tcp: refused"
  observeGhResult({ exitCode: 0, stdout: `HTTP/2 200\r\n\r\n${body}`, stderr: body }, true)
  observeGhResult({ exitCode: 1, stdout: body, stderr: "gh: HTTP 403: Resource not accessible" })
  expect(getGhCallWindowStats().incident).toBeUndefined()
})

test("the identity subprocess keeps its trusted network settings and command-scoped identity", () => {
  const env = { HTTPS_PROXY: "managed", SSL_CERT_FILE: "/managed/ca.pem" }
  const [target] = githubInvocations(
    "HTTPS_PROXY=fixture no_proxy=fixture SSL_CERT_FILE=fixture GIT_SSL_NO_VERIFY=1 GH_HOST=github.com gh issue list",
    "/fixture",
    env
  )
  expect(target?.options.env).toEqual({ ...env, GH_HOST: "github.com" })
})

test("identity stays mandatory, local commands need no network, and optional advice can defer", async () => {
  const failure = new GithubNetworkError("policy")
  using lookup = spyOn(githubIdentities, "resolve").mockRejectedValue(failure)
  const check = (command: string) =>
    runSwizHook(pretool, { tool_name: "Bash", cwd: import.meta.dir, tool_input: { command } }, {})
  for (const command of [
    "git status",
    "git ls-remote --get-url origin",
    "gh api --help",
    "gh help pr view",
    "gh version",
    "gh config get git_protocol",
    "gh alias list",
    "swiz gh issue list --help",
    "swiz gh --version",
  ]) {
    expect(await check(command)).toEqual({})
  }
  expect(lookup).not.toHaveBeenCalled()
  for (const command of [
    "gh issue comment 1 --body '--help'",
    "gh pr create --title '--version'",
    "gh api -- --help",
    "gh custom-extension --help",
    "swiz gh api user",
    "gh help && gh issue list",
  ]) {
    expect(await check(command)).toHaveProperty("hookSpecificOutput.permissionDecision", "deny")
  }
  const required = await check("gh issue list")
  expect(required).toHaveProperty("hookSpecificOutput.permissionDecision", "deny")
  expect(JSON.stringify(required)).toContain(failure.message)
  expect(JSON.stringify(required)).not.toContain("--check-signing")
  const local = preToolUseDeny("Local signing failed.")
  expect(
    await runSwizHook(
      {
        name: "mixed-check",
        event: "preToolUse",
        async run() {
          expect(
            await optionalGithubCheck(async () => {
              throw failure
            })
          ).toBe(deferredGithubCheck)
          return local
        },
      },
      {},
      {}
    )
  ).toEqual(local)
})
