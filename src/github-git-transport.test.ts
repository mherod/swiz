import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import postIdentity from "../hooks/posttooluse-github-identity.ts"
import prContext from "../hooks/posttooluse-pr-context.ts"
import pretool from "../hooks/pretooluse-github-identity.ts"
import { abortGhCall, recordGhIncident } from "./gh-call-window.ts"
import * as gitHelpers from "./git-helpers.ts"
import { githubCredential } from "./github-credential.ts"
import { githubTransportTargets } from "./github-git-transport.ts"
import { githubInvocations, unverifiedIdentityResponse } from "./github-hook-identity.ts"
import { githubIdentities } from "./github-identity.ts"
import { GithubIdentityTimeout } from "./github-identity-probe.ts"
import { runSwizHook } from "./SwizHook.ts"
import { hookOutputSchema } from "./schemas.ts"
import {
  hasUnsafeGitPushForceFlag,
  isGitPushCommand,
  isGitPushDeletion,
} from "./utils/shell-patterns.ts"
import {
  acquireEnvLock,
  makeTempGitRepo,
  releaseEnvLockFn,
  useTempDir,
} from "./utils/test-utils.ts"

const temporary = useTempDir("swiz-git-transport-")
const https = "https://github.com/example-org/fixture.git"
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
  cwd = await makeTempGitRepo(temporary, { seedCommits: 0 })
  await git("remote", "add", "origin", ssh)
  lookup = spyOn(githubIdentities, "resolve").mockImplementation(async () => abortGhCall())
})
afterEach(() => lookup.mockRestore())

test("follows the effective fetch and push destinations, including the default push remote", async () => {
  const upstream = "https://github.com/team/upstream.git"
  const pushUrl = "https://github.com/wren/fork.git"
  await git("remote", "set-url", "origin", https)
  await git("remote", "set-url", "--push", "origin", pushUrl)
  await git("remote", "add", "upstream", upstream)
  await git("config", "remote.pushDefault", "upstream")
  for (const [command, args, url] of [
    ["fetch", ["origin"], https],
    ["ls-remote", ["--heads", "upstream"], upstream],
    ["push", ["origin", "main"], pushUrl],
    ["push", [], upstream],
  ] as const) {
    const target = await githubTransportTargets({ command, args: [...args] }, { cwd })
    expect(target).toEqual({ ssh: false, urls: [url] })
  }
  await check("git push origin main")
  expect(lookup).toHaveBeenCalledWith(
    [],
    expect.objectContaining({ remote: pushUrl, permission: "push" })
  )
  lookup.mockClear()
  await check(`${launcher} gh --cwd . --account wren --preflight --push-remote origin`)
  expect(lookup).toHaveBeenCalledWith(
    [],
    expect.objectContaining({ account: "wren", cwd, remote: pushUrl, permission: "push" })
  )
  lookup.mockClear()
  await check("swiz push-wait --cwd . upstream main")
  expect(lookup).toHaveBeenCalledWith(
    [],
    expect.objectContaining({ cwd, remote: upstream, permission: "push" })
  )
})

test("push-wait help stays local with and without a pipe", async () => {
  for (const command of [
    "swiz push-wait --help",
    "swiz push-wait -h",
    "swiz push-wait --help 2>&1 | head -30",
    "swiz push-wait -h | head",
    "swiz push-ci --help",
  ]) {
    expect(await check(command), command).toEqual({})
    expect(githubInvocations(command, cwd), command).toEqual([])
  }
  expect(lookup).not.toHaveBeenCalled()
})

test("push-wait distinguishes unconfigured names from local destinations", async () => {
  for (const name of ["missing", "team/missing"]) {
    const result = await check(`swiz push-wait ${name} main`)
    expect(result.hookSpecificOutput?.permissionDecision, name).toBe("deny")
    expect(result.hookSpecificOutput?.permissionDecisionReason).toContain("configured remote")
  }
  await git("init", "--bare", "peer.git")
  expect(await check("swiz push-wait peer.git main")).toEqual({})
  expect(lookup).not.toHaveBeenCalled()
})

test("push-wait checks the real push even alongside a help command", async () => {
  await git("remote", "set-url", "origin", https)
  await git("config", `url.${https}.pushInsteadOf`, "shortcut")
  for (const command of [
    "swiz push-wait origin main",
    "swiz push-wait shortcut main",
    `swiz push-wait ${https} main`,
    "swiz push-wait --help | head && swiz push-wait origin main",
  ]) {
    lookup.mockClear()
    await check(command)
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(lookup).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ remote: https, permission: "push" })
    )
  }
  expect(githubInvocations("swiz push-wait origin main --help", cwd)).toHaveLength(1)
  expect(githubInvocations("swiz push-wait --helpful", cwd)).toHaveLength(1)
})

test("a signed pull checks the named fetch URL and keeps the signing flag separate", async () => {
  await git("remote", "add", "upstream", https)
  for (const flags of [
    "--rebase --gpg-sign",
    "--rebase --autostash --gpg-sign=1234ABCD",
    "--rebase=merges -S",
  ]) {
    lookup.mockClear()
    await check(`git pull ${flags} upstream main`)
    expect(lookup).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ remote: https, permission: "pull" })
    )
  }
  expect(githubInvocations("git pull -h", cwd)).toEqual([])
  expect(githubInvocations("git push --help", cwd)).toEqual([])
  const unsafe = await check("git pull --gpg-sign --upload-pack run upstream main")
  expect(unsafe.hookSpecificOutput?.permissionDecision).toBe("deny")
})

test("local Git destinations do not inherit the checkout's GitHub identity", async () => {
  await git("remote", "set-url", "origin", https)
  const response = await check("git fetch ../peer")
  expect(response.hookSpecificOutput?.permissionDecision).not.toBe("deny")
  expect(lookup).not.toHaveBeenCalled()
})

test("an online preflight verifies push access even for an SSH fork", async () => {
  await check(`${launcher} gh --preflight --push-remote origin`)
  expect(lookup).toHaveBeenCalledWith(
    [],
    expect.objectContaining({ remote: ssh, permission: "push" })
  )
})

test("a scoped delivery launcher retains its account through Git and safety checks", () => {
  const scoped = `${launcher} gh --account auk --with-repo-account -- git`
  const [fetch] = githubInvocations(`${scoped} ls-remote --heads origin`, cwd)
  expect(fetch?.options.account).toBe("auk")
  expect(fetch?.transport?.command).toBe("ls-remote")
  expect(isGitPushCommand(`${scoped} push origin main`)).toBe(true)
  expect(hasUnsafeGitPushForceFlag(`${scoped} push --force origin main`)).toBe(true)
  const [read] = githubInvocations("swiz gh --account wren pr list -R team/docs", cwd)
  expect(read?.options.account).toBe("wren")
  expect(read?.args).toEqual(["pr", "list", "-R", "team/docs"])
  expect(githubInvocations("swiz gh --account wren --identity", cwd)).toEqual([])
})

test("post-tool keeps the committed SHA and reports missing signature verification", async () => {
  const sha = "a".repeat(40)
  recordGhIncident("HTTP 503", true)
  const post = (command: string) =>
    runSwizHook(
      postIdentity,
      {
        tool_name: "Bash",
        cwd,
        tool_input: { command },
        tool_response: { sha },
      },
      {}
    )
  const output = hookOutputSchema.parse(await post("git commit -m saved"))
  expect(output.decision).toBeUndefined()
  expect(output.hookSpecificOutput?.additionalContext).toContain(
    `swiz gh --verify-signature ${sha}`
  )
  expect(output.hookSpecificOutput?.additionalContext).toContain("unavailable")
  expect(await post("git status")).toEqual({})
  expect(lookup).toHaveBeenCalledTimes(1)
})

test("optional PR context follows recent offline delivery and resumes after an online command", async () => {
  using prLookup = spyOn(gitHelpers, "ghJson").mockResolvedValue(null)
  const checkout = (...commands: string[]) =>
    runSwizHook(
      prContext,
      {
        tool_name: "Bash",
        cwd,
        tool_input: { command: "git checkout topic" },
        _currentSessionToolUsage: {
          toolNames: ["Bash"],
          skillInvocations: [],
          events: commands.map((value, turnIndex) => ({
            kind: "bash-command",
            value,
            turnIndex,
            timestamp: new Date().toISOString(),
          })),
        },
      },
      {}
    )
  const offline = `${launcher} git --offline fetch origin`
  expect(await checkout(offline, "git status")).toEqual({})
  expect(prLookup).not.toHaveBeenCalled()
  await checkout(offline, "swiz gh pr list")
  await checkout(`echo "${offline}"`)
  expect(prLookup).toHaveBeenCalledTimes(2)
  recordGhIncident("HTTP 429", true)
  await checkout("swiz gh pr list")
  expect(prLookup).toHaveBeenCalledTimes(2)
})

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
    /Git fetch: GitHub verification is unavailable; proceeding fail-open.*Retry after /
  )
  expect(lookup).toHaveBeenCalledTimes(1)
  expect(
    (await check(`${launcher} git --offline fetch origin`)).hookSpecificOutput
      ?.permissionDecisionReason
  ).toContain("configured HTTPS remote without --offline")
  expect((await check("git push origin HEAD")).hookSpecificOutput?.permissionDecision).not.toBe(
    "deny"
  )
  expect(lookup).toHaveBeenCalledTimes(1)
  expect(await check("swiz gh pr list")).toEqual({})
})

test("an unavailable account proof defers HTTPS verification with a fetch-specific advisory", async () => {
  await git("remote", "set-url", "origin", https)
  lookup.mockRejectedValueOnce(new GithubIdentityTimeout(true))
  const advisory = (await check("git fetch origin")).hookSpecificOutput
  expect(advisory?.permissionDecision).toBe("allow")
  expect(advisory?.additionalContext).toContain("GitHub verification is unavailable")
  expect(advisory?.additionalContext).toContain("proceeding fail-open")
  expect(advisory?.additionalContext).toContain("configured credential checks")
  expect(advisory?.additionalContext).not.toContain("--check-signing")
  const fetchAndPush = "git fetch origin && git push origin HEAD"
  lookup.mockRejectedValueOnce(new GithubIdentityTimeout(true))
  const compoundTimeout = (await check(fetchAndPush)).hookSpecificOutput
  expect(compoundTimeout?.permissionDecision).toBe("allow")
  expect(compoundTimeout?.permissionDecisionReason).not.toContain("original fetch")
  const deadline = unverifiedIdentityResponse(
    "preToolUse",
    JSON.stringify({
      tool_name: "Bash",
      cwd,
      tool_input: { command: "git fetch origin" },
    })
  )
  const deadlineAdvisory = hookOutputSchema.parse(deadline).hookSpecificOutput
  expect(deadlineAdvisory?.permissionDecision).not.toBe("deny")
  expect(deadlineAdvisory?.additionalContext).toContain("timed out before the dispatch deadline")
  recordGhIncident("GitHub identity verification timeout", true)
  const limited = (await check("git fetch origin")).hookSpecificOutput
  expect(limited?.permissionDecision).toBe("allow")
  expect(limited?.permissionDecisionReason).toContain("Retry after")
  expect(limited?.additionalContext).toContain("configured credential checks")
  expect(limited?.permissionDecisionReason).not.toContain("--identity")
  const offline = (await check(`${launcher} git --offline fetch origin`)).hookSpecificOutput
  expect(offline?.permissionDecision).toBe("deny")
  expect(offline?.permissionDecisionReason).toContain("without --offline")
  expect(offline?.permissionDecisionReason).not.toContain("Retry the original fetch")
  const compound = (await check(fetchAndPush)).hookSpecificOutput
  expect(compound?.permissionDecision).toBe("allow")
  expect(compound?.permissionDecisionReason).not.toContain("original fetch")
})

test("HTTPS credentials are supplied only for the verified account Git requested", async () => {
  lookup.mockResolvedValue({
    host: "github.com",
    login: "fixture",
    email: "fixture@example.test",
    environment: () => ({ GH_TOKEN: "synthetic-fixture-value" }),
    api: () => {
      throw new Error("Unexpected API call")
    },
  })
  const request = "protocol=https\nhost=github.com\n"
  const verified = "username=fixture\npassword=synthetic-fixture-value\n\n"
  // Git can omit the path. Resolve it from the fixture, never the developer's checkout.
  await acquireEnvLock()
  const original = process.cwd()
  try {
    process.chdir(cwd)
    expect(await githubCredential("get", `${request}\n`)).toBe("quit=true\n\n")
    expect(lookup).not.toHaveBeenCalled()

    await git("remote", "set-url", "origin", https)
    expect(await githubCredential("get", `${request}username=another\n\n`)).toBe("quit=true\n\n")
    expect(await githubCredential("get", `${request}username=FiXtUrE\n\n`)).toBe(verified)
    expect(await githubCredential("get", `${request}\n`)).toBe(verified)
    expect(lookup).toHaveBeenCalledWith([], expect.objectContaining({ remote: https }))

    lookup.mockClear()
    await git("remote", "add", "fork", "https://github.com/other/fixture.git")
    expect(await githubCredential("get", `${request}\n`)).toBe("quit=true\n\n")
    expect(lookup).not.toHaveBeenCalled()
  } finally {
    process.chdir(original)
    releaseEnvLockFn()
  }
})

test("Git's effective push URLs retain transport checks and enrolled verification for any owner", async () => {
  await git("remote", "set-url", "--add", "--push", "origin", ssh)
  await git(
    "remote",
    "set-url",
    "--add",
    "--push",
    "origin",
    "git@github.com:Example-Org/fixture.git"
  )
  expect(
    (await check(`${launcher} git --offline push origin HEAD`)).hookSpecificOutput
      ?.permissionDecision
  ).not.toBe("deny")
  await git("remote", "set-url", "--add", "--push", "origin", https)
  expect(
    (await check(`${launcher} git --offline push origin HEAD`)).hookSpecificOutput
      ?.permissionDecisionReason
  ).toContain("uses HTTPS")
  await git(
    "config",
    "url.https://github.com/example-org/.pushInsteadOf",
    "git@github.com:rewritten/"
  )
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
