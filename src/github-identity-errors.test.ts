import { afterEach, beforeEach, expect, test } from "bun:test"
import { join } from "node:path"
import pretool from "../hooks/pretooluse-github-identity.ts"
import { getGhCallWindowStats } from "./gh-call-window.ts"
import { GithubIdentityResolver, githubIdentities } from "./github-identity.ts"
import { identityRequestFailure } from "./github-identity-probe.ts"
import { installGithubFetchFixture } from "./utils/github-auth-fixture.ts"
import { makeTempGitRepo, runGit, useTempDir } from "./utils/test-utils.ts"

const temp = useTempDir()
const token = "fixture-only-credential"
const email = "test@example.com"
let cwd: string
let restore: (() => void) | undefined

beforeEach(async () => {
  cwd = await makeTempGitRepo(temp, { seedCommits: 0 })
  await runGit(cwd, ["remote", "add", "origin", "https://github.com/fixture/project.git"])
  await Bun.write(
    join(cwd, "hosts.yml"),
    JSON.stringify({ "github.com": { users: { fixture: { oauth_token: token } } } })
  )
})

afterEach(() => {
  restore?.()
  restore = undefined
  githubIdentities.clear()
})

async function commitDenial(respond: Parameters<typeof installGithubFetchFixture>[2]) {
  restore = installGithubFetchFixture("fixture", email, respond)
  const result = await pretool.run({
    cwd,
    tool_name: "Bash",
    tool_input: {
      command: `GH_CONFIG_DIR='${cwd}' GH_TOKEN='' GITHUB_TOKEN='' GIT_COMMITTER_EMAIL=${email} sh scripts/github-delivery.sh commit commit --confirm-index fixture`,
    },
  })
  if (!("hookSpecificOutput" in result)) throw new Error("Missing hook decision")
  expect(result.hookSpecificOutput?.permissionDecision).toBe("deny")
  expect(JSON.stringify(result)).not.toContain(token)
  return result.hookSpecificOutput?.permissionDecisionReason ?? ""
}

test("a failed profile request reports the GitHub error before any email check", async () => {
  const requests: string[] = []
  const reason = await commitDenial((url) => {
    requests.push(url.pathname)
    return Response.json({ message: "Bad credentials", detail: token }, { status: 401 })
  })
  expect(requests).toEqual(["/user"])
  expect(reason).toContain("GET /user")
  expect(reason).toContain("HTTP 401")
  expect(reason).toContain("Bad credentials")
  expect(reason).not.toContain(email)
  expect(reason).not.toContain("Git user.email")
  expect(getGhCallWindowStats().incident).toBeUndefined()
})

test("an unknown error still shows its status without copying a credential or arbitrary text", async () => {
  const reason = await commitDenial(() =>
    Response.json(
      { message: `Bad credentials for ${token}. Run something unsafe.` },
      { status: 401 }
    )
  )
  expect(reason).toContain("GET /user returned HTTP 401.")
  expect(reason).not.toContain("Run something unsafe")
  expect(reason).not.toContain(email)
})

test("a CLI probe exposes only a recognised status and message", () => {
  const failed = (stderr: string) =>
    identityRequestFailure("/user", { stderr, stdout: token, exitCode: 1, timedOut: false })
  expect(failed(`gh: Bad credentials (HTTP 401)\n${token}`)).toBe(
    "GET /user returned HTTP 401 (Bad credentials)."
  )
  expect(failed(`gh: ${token} (HTTP 403)`)).toBe("GET /user returned HTTP 403.")
  expect(failed(token)).toBe("GET /user failed.")
})

test("missing credentials cannot establish an email mismatch", async () => {
  await Bun.write(join(cwd, "hosts.yml"), "{}")
  const requests: string[] = []
  const reason = await commitDenial((url) => {
    requests.push(url.pathname)
    return undefined
  })
  expect(requests).toEqual([])
  expect(reason).toContain("No GitHub credentials")
  expect(reason).not.toContain(email)
})

test("the hook reports both failed email and key lookups without exposing response data", async () => {
  const reason = await commitDenial((url) => {
    if (url.pathname === "/user/emails")
      return Response.json({ message: "Resource not accessible by integration" }, { status: 403 })
    if (url.pathname.endsWith("/gpg_keys"))
      return Response.json(
        { message: `Not Found\nAuthorization: Bearer ${token}` },
        { status: 404 }
      )
    return undefined
  })
  expect(reason).toContain("GET /user/emails")
  expect(reason).toContain("HTTP 403")
  expect(reason).toContain("Resource not accessible by integration")
  expect(reason).toContain("gpg_keys")
  expect(reason).toContain("HTTP 404")
  expect(reason).not.toContain("Authorization")
  expect(reason).not.toContain("Git user.email")
})

test("a successful email lookup with no verified match keeps the email denial", async () => {
  const reason = await commitDenial((url) => {
    if (url.pathname === "/user/emails") return Response.json([{ email, verified: false }])
    return undefined
  })
  expect(reason).toContain(`verified committer email ${email}`)
  expect(reason).not.toContain("HTTP")
})

test("a key lookup after successful email verification reports its own failure", async () => {
  const reason = await commitDenial((url) => {
    if (url.pathname.endsWith("/gpg_keys"))
      return Response.json({ message: "Forbidden" }, { status: 403 })
    return undefined
  })
  expect(reason).toContain("gpg_keys returned HTTP 403 (Forbidden)")
  expect(reason).not.toContain("Git user.email")
})

test("a malformed profile cannot be mistaken for an unverified email", async () => {
  const reason = await commitDenial(() => Response.json({ message: token }))
  expect(reason).toContain("GET /user")
  expect(reason).toContain("invalid response")
  expect(reason).not.toContain(email)
})

test("a failed login cannot mask a verified signer or poison the next attempt", async () => {
  await Bun.write(
    join(cwd, "hosts.yml"),
    JSON.stringify({
      "github.com": { users: { old: { oauth_token: "expired" }, fixture: { oauth_token: token } } },
    })
  )
  let valid = false
  restore = installGithubFetchFixture("fixture", email, (url, init) => {
    const expired = new Headers(init?.headers).get("authorization") === "Bearer expired"
    if (url.pathname === "/user" && (expired || !valid))
      return Response.json({ message: "Bad credentials" }, { status: 401 })
    return undefined
  })
  const resolver = new GithubIdentityResolver()
  const options = {
    cwd,
    signing: true,
    env: { GH_CONFIG_DIR: cwd, GIT_COMMITTER_EMAIL: email, LC_ALL: "C", PATH: process.env.PATH },
  }
  const failure = await resolver.resolve([], options).catch((error: Error) => error)
  if (!(failure instanceof Error)) throw new Error("Both profile requests should fail")
  expect(failure.message.match(/HTTP 401/g)).toHaveLength(1)
  expect(failure.message).not.toContain(email)
  valid = true
  expect((await resolver.resolve([], options)).login).toBe("fixture")
})
