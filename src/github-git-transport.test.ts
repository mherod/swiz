import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import pretool from "../hooks/pretooluse-github-identity.ts"
import { abortGhCall, recordGhIncident } from "./gh-call-window.ts"
import { githubInvocations } from "./github-hook-identity.ts"
import { githubIdentities } from "./github-identity.ts"
import { runSwizHook } from "./SwizHook.ts"
import { hookOutputSchema } from "./schemas.ts"
import {
  hasUnsafeGitPushForceFlag,
  isGitPushCommand,
  isGitPushDeletion,
} from "./utils/shell-patterns.ts"
import { useTempDir } from "./utils/test-utils.ts"

const temporary = useTempDir("swiz-git-transport-")
const https = "https://github.com/openai/fixture.git"
const ssh = "git@github.com:fixture/fixture.git"
const launcher = "sh '/skills/scripts/github-delivery.sh'"
let cwd: string
let lookup: ReturnType<typeof spyOn<typeof githubIdentities, "resolve">>

async function git(...args: string[]) {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
  expect(code, err).toBe(0)
}

const check = async (command: string) =>
  hookOutputSchema.parse(
    await runSwizHook(pretool, { tool_name: "Bash", cwd, tool_input: { command } }, {})
  )

beforeEach(async () => {
  cwd = await temporary.create()
  await git("init", "--quiet")
  await git("remote", "add", "origin", ssh)
  lookup = spyOn(githubIdentities, "resolve").mockImplementation(async () => abortGhCall())
})
afterEach(() => lookup.mockRestore())

test("plain and wrapped SSH operations avoid the API even during a shared incident", async () => {
  recordGhIncident("HTTP 429", true)
  for (const command of [
    "git fetch origin",
    "git fetch --prune origin",
    "git ls-remote --refs origin",
    "git pull --ff-only origin main",
    "git push origin HEAD:refs/heads/topic",
    `${launcher} git --offline fetch origin`,
    `${launcher} gh --with-repo-account --offline -- git fetch origin`,
    `${launcher} git --offline push ${ssh} HEAD:refs/heads/topic`,
  ]) {
    expect((await check(command)).hookSpecificOutput?.permissionDecision, command).not.toBe("deny")
  }
  expect(lookup).not.toHaveBeenCalled()
  expect(githubInvocations("git ls-remote --get-url origin", cwd)).toEqual([])
  expect(githubInvocations(`${launcher} git --offline ls-remote --get-url -- origin`, cwd)).toEqual(
    []
  )
  expect(githubInvocations("git ls-remote --get-url --no-get-url origin", cwd)).toHaveLength(1)
  expect(githubInvocations("git ls-remote --upload-pack --get-url origin", cwd)).toHaveLength(1)
})

test("a distinct SSH push URL never qualifies an HTTPS fetch", async () => {
  await git("remote", "set-url", "origin", https)
  await git("remote", "set-url", "--push", "origin", ssh)
  recordGhIncident("HTTP 503", true)
  expect((await check("git fetch origin")).hookSpecificOutput?.permissionDecisionReason).toMatch(
    /Git fetch requires live GitHub verification.*Retry after /
  )
  expect(lookup).toHaveBeenCalledTimes(1)
  expect(
    (await check(`${launcher} git --offline fetch origin`)).hookSpecificOutput
      ?.permissionDecisionReason
  ).toContain("HTTPS and requires live")
  expect((await check("git push origin HEAD")).hookSpecificOutput?.permissionDecision).not.toBe(
    "deny"
  )
  expect(lookup).toHaveBeenCalledTimes(1)
  expect((await check("swiz gh pr list")).suppressOutput).toBe(true)
})

test("Git's effective push URLs retain organization policy and enrolled verification", async () => {
  await git("remote", "set-url", "--add", "--push", "origin", ssh)
  await git("remote", "set-url", "--add", "--push", "origin", "git@github.com:OpenAI/fixture.git")
  expect(
    (await check(`${launcher} git --offline push origin HEAD`)).hookSpecificOutput
      ?.permissionDecisionReason
  ).toContain("require HTTPS")
  await git("config", "url.https://github.com/openai/.pushInsteadOf", "git@github.com:rewritten/")
  expect(
    (await check(`${launcher} git --offline push git@github.com:rewritten/fixture.git HEAD`))
      .hookSpecificOutput?.permissionDecisionReason
  ).toContain("HTTPS")
  await git(
    "config",
    "--add",
    "swiz.offlineSigner",
    JSON.stringify(["fixture@example.test", "github.com"])
  )
  expect(
    (await check(`${launcher} git --offline push ${ssh} HEAD`)).hookSpecificOutput
      ?.permissionDecisionReason
  ).toMatch(/pre-push|pre-push hooks/)
  expect(lookup).not.toHaveBeenCalled()
})

test("the offline flag cannot authorize ambiguous Git arguments or hide a push from guards", async () => {
  for (const cmd of [
    "fetch --all",
    "fetch --multiple origin other",
    "push --repo=elsewhere origin HEAD",
  ]) {
    expect(
      (await check(`${launcher} git --offline ${cmd}`)).hookSpecificOutput?.permissionDecision
    ).toBe("deny")
  }
  expect(lookup).not.toHaveBeenCalled()
  for (const prefix of [
    `${launcher} git --offline`,
    `${launcher} gh --with-repo-account --offline -- git`,
  ]) {
    expect(isGitPushCommand(`${prefix} push origin HEAD`)).toBe(true)
    expect(isGitPushDeletion(`${prefix} push origin HEAD`)).toBe(false)
    expect(isGitPushDeletion(`${prefix} push origin :refs/heads/topic`)).toBe(true)
    expect(hasUnsafeGitPushForceFlag(`${prefix} push --force origin HEAD`)).toBe(true)
    expect(isGitPushCommand(`echo "${prefix} push origin HEAD"`)).toBe(false)
  }
})
