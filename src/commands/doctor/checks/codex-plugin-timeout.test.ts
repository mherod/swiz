import { expect, test } from "bun:test"
import { symlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { canonicalizePath } from "../../../project-identity.ts"
import { runCommandInProcess, useTempDir } from "../../../utils/test-utils.ts"
import { doctorCommand, runPostInstallDoctor } from "../../doctor.ts"
import { DIAGNOSTIC_CHECKS } from "./index.ts"

const temp = useTempDir("codex-plugin-timeout-")
const enabled = '[plugins."codex@openai-codex"]\nenabled = true\n'
const original = `{
  "description": "Keep the original formatting",
  "hooks": {
    "SessionStart": [{"hooks": [{"type":"command","command":"start","timeout":5}]}],
    "SessionEnd": [
      {"matcher":"quit","hooks":[
        {"type":"command","command":"first","timeout":5,"custom":true},
        {"type":"command","command":"default","timeoutSec":5},
        {"type":"command","command":"short","timeout":2},
        {"type":"command","command":"limit","timeout":3},
        {"type":"prompt","prompt":"unrelated","timeout":10}
      ]},
      {"hooks":[{"type":"command","command":"second","timeout":15}]}
    ],
    "Stop": [{"hooks": [{"type":"command","command":"review","timeout":900}]}]
  }
}
`
const repaired = original
  .replace('"first","timeout":5', '"first","timeout":3')
  .replace('"second","timeout":15', '"second","timeout":3')

function pluginPath(root: string, version = "1.0.10"): string {
  return join(root, "plugins/cache/openai-codex/codex", version, "hooks/hooks.json")
}

async function pluginFixture(config = enabled) {
  const home = canonicalizePath(await temp.create())
  const directory = join(home, "custom-codex")
  const path = pluginPath(directory)
  await Bun.write(join(directory, "config.toml"), config)
  await Bun.write(path, original)
  const options = {
    cwd: home,
    env: { HOME: home, CODEX_HOME: directory, AI_TEST_NO_BACKEND: "1" },
  }
  const scoped = (...args: string[]) =>
    runCommandInProcess(doctorCommand, ["--codex-hooks", ...args], options)
  return { home, directory, path, options, scoped }
}

test("scoped doctor caps only oversized SessionEnd commands in the enabled OpenAI plugin", async () => {
  const { home, directory, path, scoped } = await pluginFixture()
  const others = [
    pluginPath(directory, "1.0.9"),
    pluginPath(join(home, ".codex")),
    path.replace("openai-codex/codex", "another-marketplace/codex"),
    path.replace("openai-codex/codex", "openai-codex/another-plugin"),
  ]
  for (const other of others) await Bun.write(other, original)
  const report = await scoped()
  expect(report.exitCode).toBe(0)
  expect(report.stdout).toContain(`clamping SessionEnd hook timeout to 3s in ${path}`)
  expect(report.stdout).toContain("swiz doctor --codex-hooks --fix")
  expect(report.stdout).toContain("all codex@openai-codex hooks in /hooks")
  expect(await Bun.file(path).text()).toBe(original)
  expect(await Bun.file(`${path}.bak`).exists()).toBe(false)

  const fixed = await scoped("--fix")
  expect(fixed.exitCode).toBe(0)
  expect(fixed.stdout).toContain(`${path}.bak`)
  expect(fixed.stdout).toContain("review all codex@openai-codex hooks in /hooks")
  expect(fixed.stdout).not.toContain("clamping")
  expect(await Bun.file(path).text()).toBe(repaired)
  expect(await Bun.file(join(directory, "config.toml")).text()).toBe(enabled)
  for (const other of others) {
    expect(await Bun.file(other).text()).toBe(original)
    expect(await Bun.file(`${other}.bak`).exists()).toBe(false)
  }
  const repeat = await scoped("--fix")
  expect(repeat.exitCode).toBe(0)
  expect(repeat.stdout).not.toContain(".bak")
  expect(await Bun.file(`${path}.bak`).text()).toBe(original)
})

test("one scoped fix repairs both warnings in the default home without granting trust", async () => {
  const home = canonicalizePath(await temp.create())
  const root = join(home, ".codex")
  const path = pluginPath(root, "1.0.6")
  const state =
    '[hooks.state."codex@openai-codex:hooks/hooks.json:session_end:0:0"]\ntrusted_hash = "original"\n'
  const config = `${enabled}\n${state}\n[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "start"\n`
  await Bun.write(join(root, "config.toml"), config)
  await Bun.write(join(root, "hooks.json"), original)
  await Bun.write(path, original)
  const result = await runCommandInProcess(doctorCommand, ["--fix", "--codex-hooks"], {
    cwd: home,
    env: { HOME: home, CODEX_HOME: undefined, AI_TEST_NO_BACKEND: "1" },
  })
  expect(result.exitCode).toBe(0)
  expect(result.stdout).toContain("Consolidated")
  expect(result.stdout).toContain("2 passed")
  expect(await Bun.file(path).text()).toBe(repaired)
  expect(await Bun.file(join(root, "config.toml.bak")).text()).toBe(config)
  expect((await Bun.file(join(root, "config.toml")).text()).trim()).toBe(
    `${enabled}\n${state}`.trim()
  )
  const userHooks = await Bun.file(join(root, "hooks.json")).json()
  expect(userHooks.hooks.SessionEnd).toEqual(JSON.parse(original).hooks.SessionEnd)
})

test("general doctor and post-install report the timeout, only explicit --fix changes it", async () => {
  const { options, path } = await pluginFixture()
  const allChecks = DIAGNOSTIC_CHECKS.filter((c) => c.name === "codex-plugin-timeout")
  const post = await runCommandInProcess(
    { name: "post", description: "", run: () => runPostInstallDoctor({ allChecks }) },
    [],
    options
  )
  expect(post.stdout).toContain("clamping SessionEnd")
  const general = {
    ...options,
    commandOptions: {
      allChecks,
      autoCleanup: async () => {},
      notifyDaemon: async () => {},
      fixStaleConfigs: async () => {},
    },
  }
  expect((await runCommandInProcess(doctorCommand, [], general)).stdout).toContain(
    "swiz doctor --fix"
  )
  expect(await Bun.file(path).text()).toBe(original)
  const fixed = await runCommandInProcess(doctorCommand, ["--fix"], general)
  expect(fixed.exitCode).toBe(0)
  expect(await Bun.file(path).text()).toBe(repaired)
  expect(await Bun.file(`${path}.bak`).text()).toBe(original)
})

test.each([
  "",
  enabled.replace("true", "false"),
  `[features]\nhooks = false\n${enabled}`,
  `[features]\nplugins = false\n${enabled}`,
])("ignores inactive plugin caches with config %j", async (config) => {
  const { path, scoped } = await pluginFixture(config)
  const result = await scoped("--fix")
  expect(result.exitCode).toBe(0)
  expect(result.stdout).not.toContain(path)
  expect(await Bun.file(path).text()).toBe(original)
  expect(await Bun.file(`${path}.bak`).exists()).toBe(false)
})

test.each([
  "{",
  '{"hooks":{"SessionEnd":{}}}',
  original.replace('"timeout":15', '"timeout":"15"'),
  original.replace('"timeout":15', '"timeout":15,"timeout":1'),
])("invalid hook data prevents partial timeout repairs", async (bad) => {
  const { path, scoped } = await pluginFixture()
  await Bun.write(path, bad)
  const result = await scoped("--fix")
  expect(result.exitCode).not.toBe(0)
  expect(result.stderr).toContain(path)
  expect(await Bun.file(path).text()).toBe(bad)
  expect(await Bun.file(`${path}.bak`).exists()).toBe(false)
})

test("a current plugin with no SessionEnd hook leaves older versions alone", async () => {
  const { directory, path, scoped } = await pluginFixture()
  const current = pluginPath(directory, "local")
  await Bun.write(current, '{"hooks":{}}')
  const result = await scoped("--fix")
  expect(result.exitCode).toBe(0)
  expect(result.stdout).not.toContain(".bak")
  expect(await Bun.file(path).text()).toBe(original)
  expect(await Bun.file(`${current}.bak`).exists()).toBe(false)
})

test("a linked version cannot redirect the repair or cause a stale copy to be modified", async () => {
  const { home, directory, path, scoped } = await pluginFixture()
  const outside = join(home, "external")
  const target = join(outside, "hooks/hooks.json")
  await Bun.write(target, original)
  await symlink(outside, dirname(dirname(pluginPath(directory, "2.0.0"))), "dir")
  expect((await scoped("--fix")).exitCode).not.toBe(0)
  expect(await Bun.file(path).text()).toBe(original)
  expect(await Bun.file(target).text()).toBe(original)
  expect(await Bun.file(`${target}.bak`).exists()).toBe(false)
})

test("doctor refuses a linked backup without overwriting either file", async () => {
  const { home, path, scoped } = await pluginFixture()
  const outside = join(home, "unrelated")
  await Bun.write(outside, "untouched")
  await symlink(outside, `${path}.bak`)
  expect((await scoped("--fix")).exitCode).not.toBe(0)
  expect(await Bun.file(outside).text()).toBe("untouched")
  expect(await Bun.file(path).text()).toBe(original)
})
