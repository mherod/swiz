import { describe, expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { writeProjectState, writeSwizSettings } from "../settings.ts"
import {
  buildTestSettings,
  createEnforcementProjectDir,
  neutralAgentEnv,
  useTempDir,
  writeTask,
} from "./test-utils.ts"

// PROCESS_CONTRACT_TEST: runs other suites in a child `bun test` whose HOME stands in for the
// developer's real home. Check for both writes to that home and reads from the caller's project.
//
// #924: these suites wrote fixture tasks ("Push branch to remote", "subject", …) into the real
// ~/.claude/tasks. The backlog tripped task governance into blocking Edit and Bash, and stale
// in_progress rows consumed the WIP cap.
//
// To audit any selection, run it with HOME set to an empty directory, then point
// SWIZ_TASK_ROOT_GUARD_HOME at that directory and run this file; it checks that home instead.

const REPO_ROOT = join(import.meta.dir, "../..")
const CHILD_FLAG = "SWIZ_TASK_ROOT_GUARD_CHILD"
const AUDITED_HOME = process.env.SWIZ_TASK_ROOT_GUARD_HOME?.trim()

/** Suites that wrote fixture tasks into the running user's task root before #924. */
const LEAK_PRONE_SUITES = [
  "hooks/positive-path-integration.test.ts",
  "src/utils/hook-utils-edge-cases.test.ts",
]

const _tmp = useTempDir("swiz-task-root-guard-")

async function taskRootEntries(home: string): Promise<string[]> {
  try {
    return (await readdir(join(home, ".claude", "tasks"), { recursive: true })).sort()
  } catch {
    return []
  }
}

async function runGuardedSuites(cwd: string, home: string, args: string[]) {
  const proc = Bun.spawn([process.execPath, "test", "--reporter=dots", ...args], {
    cwd,
    env: neutralAgentEnv({
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      GH_CONFIG_DIR: join(home, ".config", "gh"),
      [CHILD_FLAG]: "1",
      AI_TEST_NO_BACKEND: "1",
    }),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited
  return { exitCode: proc.exitCode, output: stdout + stderr }
}

// The child run must not start another child.
describe.skipIf(process.env[CHILD_FLAG] === "1")("real task root isolation", () => {
  test.skipIf(!!AUDITED_HOME)(
    "leak-prone suites leave the user's task root untouched",
    async () => {
      const home = await _tmp.create("swiz-guard-home-")
      const { exitCode, output } = await runGuardedSuites(REPO_ROOT, home, LEAK_PRONE_SUITES)

      // The task root first: an unrelated child failure must not hide a leak.
      expect(await taskRootEntries(home)).toEqual([])
      expect({ exitCode, tail: output.slice(-2000) }).toMatchObject({ exitCode: 0 })
    },
    180_000
  )

  test.skipIf(!!AUDITED_HOME)(
    "dispatch tests ignore the caller's project state, tasks and settings",
    async () => {
      const cwd = await createEnforcementProjectDir(_tmp.create)
      const home = await _tmp.create("swiz-guard-home-")
      const foreignSession = crypto.randomUUID()
      await writeProjectState(cwd, "reviewing", foreignSession)
      // Match the full-manifest Bash payload so a leaked task lookup sees a real queue.
      await writeTask(home, "test-session", { id: "1", subject: foreignSession, status: "pending" })
      // The suite expects the default MCP bypass. An ambient HOME would turn it off.
      await writeSwizSettings(buildTestSettings({ ignoreMcpTools: false }), { home })

      const { exitCode, output } = await runGuardedSuites(cwd, home, [
        "--preload",
        join(REPO_ROOT, "src/utils/test-preload.ts"),
        join(REPO_ROOT, "src/dispatch/execute.test.ts"),
      ])
      expect(output).not.toContain(foreignSession)
      expect(output).not.toContain("Sync task state before Bash")
      expect({ exitCode, tail: output.slice(-2000) }).toMatchObject({ exitCode: 0 })
      expect(output).toMatch(/Ran [1-9]\d* tests? across 1 file\./)
    },
    180_000
  )

  test.skipIf(!AUDITED_HOME)(
    "an audited run left its stand-in home's task root empty",
    async () => {
      expect(await taskRootEntries(AUDITED_HOME!)).toEqual([])
    }
  )
})
