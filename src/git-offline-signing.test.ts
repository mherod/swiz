import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { rename, symlink } from "node:fs/promises"
import { join } from "node:path"
import { checkOfflinePushHook } from "./git-offline-signing.ts"
import type { IdentityOptions } from "./github-identity.ts"
import * as probe from "./github-identity-probe.ts"
import { quotePosixShellArg } from "./utils/shell-patterns.ts"
import { initTestGitRepo, useTempDir } from "./utils/test-utils.ts"

const temp = useTempDir("swiz-push-verifier-")
const hook = "swiz-offline-signatures"
const commandKey = `hook.${hook}.command`
const script = quotePosixShellArg(join(import.meta.dir, "git-offline-push.ts"))
const command = (bun = process.execPath) =>
  `${quotePosixShellArg(bun)} --no-env-file --config=/dev/null ${script}`
let options: IdentityOptions
let listing: string
let run: ReturnType<typeof spyOn<typeof probe, "runIdentityCommand">>

beforeEach(async () => {
  const cwd = await temp.create()
  await initTestGitRepo(cwd)
  options = {
    cwd,
    env: {
      HOME: cwd,
      XDG_CONFIG_HOME: cwd,
      GH_CONFIG_DIR: join(cwd, "gh"),
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: join(cwd, "global"),
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }
  // Exercise real Git config even on Git versions without composable hooks.
  // An apparently active listing must never override invalid config.
  listing = hook
  const original = probe.runIdentityCommand
  run = spyOn(probe, "runIdentityCommand").mockImplementation(async (args, context) => {
    if (!args.includes("hook")) return original(args, context)
    return { exitCode: 0, stdout: listing, stderr: "", timedOut: false }
  })
})

afterEach(() => run.mockRestore())

function check(...overrides: string[]) {
  const values = ["swiz.offlineSigner=fixture", `${commandKey}=${command()}`, ...overrides]
  const gitArgs = values.flatMap((value) => ["-c", value])
  return checkOfflinePushHook({ ...options, gitArgs }, [])
}

test("a warm enrolled push uses two live Git reads and notices a missing hook immediately", async () => {
  await check()
  run.mockClear()
  await check("hook.pre-push.enabled=true", `hook.${hook}.enabled=true`)
  expect(run).toHaveBeenCalledTimes(2)
  const calls = run.mock.calls.map(([args]) => args)
  expect(calls).toContainEqual(expect.arrayContaining(["config", "--null", "--get-regexp"]))
  expect(calls).toContainEqual(expect.arrayContaining(["hook", "list", "pre-push"]))
  listing = "other-hook"
  await expect(check()).rejects.toThrow("must be active")
})

test("an unenrolled hint never masks a new signer in an included config", async () => {
  await checkOfflinePushHook(options, [])
  run.mockClear()
  await checkOfflinePushHook(options, [])
  expect(run).toHaveBeenCalledTimes(1)
  await Bun.write(join(options.cwd, "global"), "[include]\npath = enrollment\n")
  const file = join(options.cwd, "enrollment")
  await Bun.write(file, "[Swiz]\nOfflineSigner = fixture\nofflineSigner =\n")
  await expect(checkOfflinePushHook(options, [])).rejects.toThrow("must be active")
  await expect(checkOfflinePushHook(options, ["--no-verify"])).rejects.toThrow("pre-push")
  await Bun.write(file, "[Swiz]\nofflineSigner =\n")
  await expect(checkOfflinePushHook(options, [])).resolves.toBeUndefined()
})

test("the last effective command wins and multiline values remain a single record", async () => {
  await check(`${commandKey}=not-bun`, `${commandKey}=${command()}`)
  await expect(check(`${commandKey}=not-bun\n${commandKey}\n${command()}`)).rejects.toThrow(
    "must be active"
  )
  await expect(check(`${commandKey}=`)).rejects.toThrow("must be active")
  await check(`swiz.offlineSigner=fixture\n${commandKey}\nnot-bun`)
})

test("effective enable flags retain Git boolean validation and environment precedence", async () => {
  for (const key of ["hook.pre-push.enabled", `hook.${hook}.enabled`]) {
    options.env = {
      ...options.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: key,
      GIT_CONFIG_VALUE_0: "off",
    }
    await expect(check()).rejects.toThrow("must be active")
    await check(`${key}=yes`)
    await expect(check(`${key}=0`)).rejects.toThrow("must be active")
    await expect(check(`${key}=invalid`, `${key}=true`)).rejects.toThrow("failed")
  }
})

test("the same parsed command must recheck a retargeted Bun symlink", async () => {
  const alias = join(options.cwd, "bun")
  const replacement = join(options.cwd, "next")
  await symlink(process.execPath, alias)
  const setting = `${commandKey}=${command(alias)}`
  await check(setting)
  await check(setting)
  await symlink(Bun.which("git")!, replacement)
  await rename(replacement, alias)
  await expect(check(setting)).rejects.toThrow("must be active")
})

test("a successful check cannot hide a cancelled or truncated config read", async () => {
  await check()
  options.signal = AbortSignal.abort()
  await expect(check()).rejects.toThrow("time limit")
  options.signal = undefined
  run.mockResolvedValueOnce({
    exitCode: 0,
    stdout: "swiz.offlinesigner",
    stderr: "",
    timedOut: false,
  })
  await expect(check()).rejects.toThrow("Incomplete")
})
