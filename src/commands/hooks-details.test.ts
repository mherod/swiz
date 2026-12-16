import { expect, test } from "bun:test"
import { join } from "node:path"
import { runCommandInProcess, useTempDir } from "../utils/test-utils.ts"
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
