import { expect, test } from "bun:test"
import { join } from "node:path"
import { inspectCodexHookSources } from "../codex-hook-config.ts"
import { withGitClient } from "../git/client.ts"
import { MockGitClient } from "../git/mock-client.ts"
import { canonicalizePath } from "../project-identity.ts"
import { createCodexHookFixture } from "../test-fixtures.ts"
import { runCommandInProcess, useTempDir } from "../utils/test-utils.ts"
import { checkCodexHookSources } from "./doctor/checks/codex-hook-sources.ts"
import { doctorCommand } from "./doctor.ts"
import { manageCommand } from "./manage.ts"

const temp = useTempDir("manage-hook-repair-")
async function fixture() {
  return createCodexHookFixture(
    canonicalizePath(await temp.create()),
    '[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype="command"\ncommand="custom"\n',
    '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"existing"}]}]}}'
  )
}

test("manage exposes validation, dry run, repair, and idempotent validation", async () => {
  const { home, directory } = await fixture()
  const options = { cwd: home, commandOptions: { home, cwd: home } }
  const invalid = await runCommandInProcess(
    manageCommand,
    ["hooks", "validate", "--codex"],
    options
  )
  expect(invalid.exitCode).not.toBe(0)
  expect(invalid.stderr).toContain("swiz manage hooks repair --codex")
  const preview = await runCommandInProcess(
    manageCommand,
    ["hooks", "repair", "--codex", "--dry-run"],
    options
  )
  expect(preview.stdout).toContain("Would move 1")
  expect((await inspectCodexHookSources(directory)).conflict).toBe(true)
  const fixed = await runCommandInProcess(manageCommand, ["hooks", "repair", "--codex"], options)
  expect(fixed.exitCode).toBe(0)
  expect(fixed.stdout).toContain("Moved 1")
  expect(
    (await runCommandInProcess(manageCommand, ["hooks", "validate", "--codex"], options)).exitCode
  ).toBe(0)
})

test("project repair never changes the home layer", async () => {
  const global = await fixture()
  const project = await fixture()
  const result = await runCommandInProcess(
    manageCommand,
    ["hooks", "repair", "--codex", "--project"],
    { commandOptions: { home: global.home, cwd: project.home } }
  )
  expect(result.exitCode).toBe(0)
  expect((await inspectCodexHookSources(global.directory)).conflict).toBe(true)
  expect((await inspectCodexHookSources(project.directory)).conflict).toBe(false)
})

test("doctor reports the conflict and --fix uses the same preserving repair", async () => {
  const { home, directory } = await fixture()
  const git = new MockGitClient()
  const options = {
    cwd: home,
    env: { HOME: home, CODEX_HOME: undefined, AI_TEST_NO_BACKEND: "1" },
    commandOptions: {
      allChecks: [{ name: "codex-hook-sources", run: () => checkCodexHookSources(directory) }],
      autoCleanup: () => Promise.resolve(),
      fixStaleConfigs: () => Promise.resolve(),
      notifyDaemon: () => Promise.resolve(),
    },
  }
  const report = await withGitClient(git, () => runCommandInProcess(doctorCommand, [], options))
  expect(report.stdout).toContain("swiz manage hooks repair --codex")
  expect((await inspectCodexHookSources(directory)).conflict).toBe(true)
  const fixed = await withGitClient(git, () =>
    runCommandInProcess(doctorCommand, ["--fix"], options)
  )
  expect(fixed.exitCode).toBe(0)
  expect(fixed.stdout).toContain("Consolidated 1")
  expect((await inspectCodexHookSources(directory)).conflict).toBe(false)
  expect(git.calls).toHaveLength(0)
})

test("doctor --codex-hooks isolates both active layers and reports the verified result", async () => {
  const fallback = await fixture()
  const user = await fixture()
  const project = await fixture()
  const unexpected = async (): Promise<never> => {
    throw new Error("unrelated doctor action")
  }
  const options = {
    cwd: project.home,
    env: { HOME: fallback.home, CODEX_HOME: user.directory, AI_TEST_NO_BACKEND: "1" },
    commandOptions: {
      allChecks: [{ name: "unrelated", run: unexpected }],
      autoCleanup: unexpected,
      fixStaleConfigs: unexpected,
      replaceAgentHooksWithSwiz: unexpected,
      fixCleanupLaunchAgent: unexpected,
      notifyDaemon: unexpected,
    },
  }
  const report = await runCommandInProcess(doctorCommand, ["--codex-hooks"], options)
  expect(report.exitCode).toBe(0)
  expect(report.stdout).toContain(`loading hooks from both ${user.directory}/hooks.json`)
  expect(report.stdout).toContain(`loading hooks from both ${project.directory}/hooks.json`)
  expect(report.stdout).toContain("swiz doctor --codex-hooks --fix")
  expect(report.stdout).not.toContain(fallback.directory)
  expect(await Bun.file(join(user.directory, "config.toml.bak")).exists()).toBe(false)
  const preview = await runCommandInProcess(
    manageCommand,
    ["hooks", "repair", "--codex", "--dry-run"],
    {
      env: options.env,
      cwd: options.cwd,
    }
  )
  expect(preview.stdout).toContain(join(user.directory, "hooks.json.bak"))

  const fixed = await runCommandInProcess(doctorCommand, ["--codex-hooks", "--fix"], options)
  expect(fixed.exitCode).toBe(0)
  expect(fixed.stdout).toContain("2 passed")
  expect(fixed.stdout).not.toContain("loading hooks from both")
  expect(fixed.stdout).toContain("/hooks")
  expect((await inspectCodexHookSources(user.directory)).conflict).toBe(false)
  expect((await inspectCodexHookSources(project.directory)).conflict).toBe(false)
  expect((await inspectCodexHookSources(fallback.directory)).conflict).toBe(true)
  const repeat = await runCommandInProcess(doctorCommand, ["--fix", "--codex-hooks"], options)
  expect(repeat.stdout).not.toContain("Consolidated")
  expect(repeat.stdout).toContain("2 passed")
})

test("scoped doctor rejects destructive combinations and never claims an unresolved fix", async () => {
  const { home, directory } = await fixture()
  const options = {
    cwd: home,
    env: { HOME: home, CODEX_HOME: directory, AI_TEST_NO_BACKEND: "1" },
    commandOptions: { fixCodexHookSources: async () => {} },
  }
  for (const flag of ["--aggressive", "clean", "--dry-run"]) {
    const result = await runCommandInProcess(
      doctorCommand,
      ["--codex-hooks", "--fix", flag],
      options
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain("Usage:")
  }
  const failed = await runCommandInProcess(doctorCommand, ["--codex-hooks", "--fix"], options)
  expect(failed.exitCode).not.toBe(0)
  expect(failed.stderr).toContain("loading hooks from both")
  expect((await inspectCodexHookSources(directory)).conflict).toBe(true)
})

test("general --fix catches a second source created by its stale-config install", async () => {
  const { home, directory } = await fixture()
  const path = join(directory, "hooks.json")
  const installed = await Bun.file(path).text()
  await Bun.write(path, "{}")
  const fixed = await runCommandInProcess(doctorCommand, ["--fix"], {
    cwd: home,
    env: { HOME: home, CODEX_HOME: directory, AI_TEST_NO_BACKEND: "1" },
    commandOptions: {
      allChecks: [
        { name: "codex-hook-sources", run: () => checkCodexHookSources(directory) },
        {
          name: "agent-config-sync",
          run: async () => ({
            name: "Codex config sync",
            status: "warn" as const,
            detail: "1 missing: Stop",
          }),
        },
      ],
      fixStaleConfigs: async () => {
        await Bun.write(path, installed)
      },
      autoCleanup: async () => {},
      notifyDaemon: async () => {},
    },
  })
  expect(fixed.exitCode).toBe(0)
  expect(fixed.stdout).toContain("Consolidated 1")
  const after = await inspectCodexHookSources(directory)
  expect(after.conflict).toBe(false)
  expect(Object.keys(after.external)).toEqual(["Stop", "SessionStart"])
})

test("rejects unsupported repair flags without changing files", async () => {
  const { home, directory } = await fixture()
  const result = await runCommandInProcess(manageCommand, ["hooks", "repair", "--cursor"], {
    commandOptions: { home },
  })
  expect(result.exitCode).not.toBe(0)
  expect((await inspectCodexHookSources(directory)).conflict).toBe(true)
})
