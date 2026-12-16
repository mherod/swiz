import { expect, test } from "bun:test"
import { join } from "node:path"
import { spawnWithTimeout } from "../utils/process-utils.ts"
import { neutralAgentEnv, runCommandInProcess, useTempDir } from "../utils/test-utils.ts"
import { hooksCommand } from "./hooks.ts"

const temp = useTempDir("swiz-hook-details-")

test("hooks --details only prints advice from the requested dispatch", async () => {
  const home = await temp.create()
  const id = crypto.randomUUID()
  const entry = {
    ts: new Date().toISOString(),
    event: "postToolUse",
    hookEventName: "PostToolUse",
    hook: "sample-hook",
    status: "ok",
    durationMs: 1,
    exitCode: 0,
    dispatchId: id,
    stdoutSnippet: JSON.stringify({
      reason: "Review the files",
      additionalContext: "Change line 4",
      systemMessage: "Change line 4",
      tool_input: "private",
    }),
  }
  const other = JSON.stringify({ reason: "unrelated" })
  const records = [
    entry,
    { ...entry, kind: "dispatch", stdoutSnippet: other },
    { ...entry, dispatchId: crypto.randomUUID(), stdoutSnippet: other },
    { ...entry, stdoutSnippet: "incomplete JSON" },
  ]
  await Bun.write(
    join(home, ".swiz/hook-logs.jsonl"),
    records.map((record) => `${JSON.stringify(record)}\n`).join("")
  )
  const options = { cwd: home, env: { HOME: home, AI_TEST_NO_BACKEND: "1" } }
  const run = (...args: string[]) =>
    runCommandInProcess(hooksCommand, ["--details", ...args], options)
  const result = await run(id)
  expect(result.exitCode, result.stderr).toBe(0)
  expect(result.stdout.trim()).toBe("[sample-hook]\nReview the files\nChange line 4")
  for (const args of [[], ["bad;command"], [id, "--source"], [crypto.randomUUID()]]) {
    expect((await run(...args)).exitCode).not.toBe(0)
  }
})

// PROCESS_CONTRACT_TEST: a local CLI exits after the dispatch, before the reader starts.
test("a second process can read a local Codex report immediately after dispatch", async () => {
  const home = await temp.create()
  const cwd = await temp.create()
  const id = crypto.randomUUID()
  const env = neutralAgentEnv({
    HOME: home,
    TMPDIR: home,
    SWIZ_DIRECT: "1",
    AI_TEST_NO_BACKEND: "1",
    SWIZ_CAPTURE_INCOMING: "0",
    SWIZ_NO_DAEMON: "1",
    SWIZ_DAEMON_PORT: "1",
  })
  const init = await spawnWithTimeout(["git", "init", "-q", "--initial-branch=main"], { cwd, env })
  expect(init.exitCode, init.stderr).toBe(0)
  await Bun.write(join(cwd, "pending.ts"), "export const pending = true\n")
  const cli = [process.execPath, join(import.meta.dir, "../../index.ts")]
  const run = await spawnWithTimeout(
    [...cli, "dispatch", "--agent", "codex", "postToolUse", "PostToolUse"],
    {
      cwd,
      env,
      timeoutMs: 15000,
      stdin: JSON.stringify({
        cwd,
        session_id: crypto.randomUUID(),
        _swizDispatchId: id,
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_use_id: "test-call",
        tool_input: { command: "git status --short" },
        tool_response: { stdout: "?? pending.ts", exit_code: 0 },
      }),
    }
  )
  expect(run.exitCode, run.stderr).toBe(0)
  expect(run.stdout).toContain("1 uncommitted file")
  const details = await spawnWithTimeout([...cli, "hooks", "--details", id], {
    cwd,
    env,
    timeoutMs: 15000,
  })
  expect(details.exitCode, details.stderr).toBe(0)
  expect(details.stdout).toContain("posttooluse-git-context")
  expect(details.stdout).toContain("1 uncommitted file")
  expect(details.stdout).not.toContain("?? pending.ts")
}, 35000)

// PROCESS_CONTRACT_TEST: the shell creates a real pipe, unlike Bun.spawn's socket pair.
test("piped CLI reports retain the final finding and complete settings JSON", async () => {
  const home = await temp.create()
  const id = crypto.randomUUID()
  const text = `${"diagnostic line\n".repeat(400)}Run bun run check.`
  const entry = {
    ts: new Date().toISOString(),
    event: "postToolUse",
    hookEventName: "PostToolUse",
    hook: "sample-hook",
    status: "ok",
    durationMs: 1,
    exitCode: 0,
    dispatchId: id,
    stdoutSnippet: JSON.stringify({ additionalContext: text }),
  }
  await Bun.write(join(home, ".swiz/hook-logs.jsonl"), `${JSON.stringify(entry)}\n`)
  const cli = [process.execPath, join(import.meta.dir, "../../index.ts")]
  const env = neutralAgentEnv({ HOME: home, SWIZ_DIRECT: "1", AI_TEST_NO_BACKEND: "1" })
  const pipe = (...args: string[]) =>
    spawnWithTimeout(["sh", "-c", '"$@" | cat', "sh", ...cli, ...args], { cwd: home, env })
  const details = await pipe("hooks", "--details", id)
  expect(details.stderr).toBe("")
  expect(details.stdout.length).toBe(text.length + "[sample-hook]\n\n".length)
  expect(details.stdout.trimEnd()).toEndWith("Run bun run check.")
  const settings = await pipe("settings", "show", "--project", "--json")
  expect(settings.stderr).toBe("")
  expect(JSON.parse(settings.stdout)).toHaveProperty("trunkMode")
}, 15000)
