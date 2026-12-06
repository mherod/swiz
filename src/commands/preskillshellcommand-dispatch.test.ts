import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { useTempDir } from "../utils/test-utils.ts"

// PROCESS_CONTRACT_TEST: injected-command failures must deny at the native stdout boundary.
const temp = useTempDir("swiz-pre-skill-dispatch-")
const index = join(import.meta.dir, "../../index.ts")
const canonical = "preSkillShellCommand"
const native = "PreSkillShellCommand"

async function run(
  options: { payload?: string; forced?: boolean; transport?: "timeout" | "unavailable" } = {}
) {
  const cwd = await temp.create()
  let command = [process.execPath, index, "dispatch"]
  if (options.transport) {
    const entry = join(cwd, "entry.ts")
    const preload = join(cwd, "preload.ts")
    await Bun.write(
      entry,
      `import { runThinDispatch } from ${JSON.stringify(join(import.meta.dir, "dispatch-bootstrap.ts"))}
await runThinDispatch(process.argv.slice(2))`
    )
    await Bun.write(
      preload,
      `import { spyOn } from "bun:test"
import * as client from ${JSON.stringify(join(import.meta.dir, "../dispatch/daemon-client.ts"))}
import * as execution from ${JSON.stringify(join(import.meta.dir, "../dispatch/execute.ts"))}
spyOn(client, "daemonClientTimeoutMs").mockReturnValue(30)
spyOn(client, "tryDaemonDispatch").mockResolvedValue({ kind: ${JSON.stringify(options.transport)} })
spyOn(execution, "executeDispatch").mockImplementation(() => new Promise(() => {}))`
    )
    command = [process.execPath, "--preload", preload, entry]
  }
  command.push("--agent", "claude", canonical, native)
  const child = Bun.spawn(command, {
    cwd,
    env: {
      ...process.env,
      HOME: cwd,
      TMPDIR: cwd,
      SWIZ_DIRECT: "1",
      SWIZ_NO_DAEMON: "1",
      SWIZ_CAPTURE_INCOMING: "0",
      SWIZ_TEST_FORCE_DISPATCH_FAILURE: options.forced ? "1" : "",
      AI_TEST_NO_BACKEND: "1",
    },
    stdin: new Blob([options.payload ?? "{}"]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(code, stderr).toBe(0)
  const output = JSON.parse(stdout.trim())
  expect(output.hookSpecificOutput).toMatchObject({
    hookEventName: native,
    permissionDecision: "deny",
  })
  expect(output.hookSpecificOutput.permissionDecisionReason).toBeTruthy()
  expect(stderr).not.toContain("Falling back to allow")
  expect(stderr).not.toContain("allowing without")
  return { output, stderr }
}

describe("PreSkillShellCommand CLI recovery", () => {
  test.each(["{", "null", "[]", "{}"])("blocks malformed input %s", async (payload) => {
    const { output, stderr } = await run({ payload })
    expect(JSON.stringify(output)).toContain("Invalid dispatch payload")
    expect(stderr).toContain("Falling back to block")
  })

  test("blocks a forced failure in the full CLI entry", async () => {
    const { output, stderr } = await run({ forced: true })
    expect(JSON.stringify(output)).toContain("forced dispatch failure")
    expect(stderr).toContain("Falling back to block")
  })

  test.each([
    "timeout",
    "unavailable",
  ] as const)("blocks when %s exhausts the thin-entry check", async (transport) => {
    const { stderr } = await run({
      transport,
      payload: JSON.stringify({ session_id: crypto.randomUUID() }),
    })
    expect(stderr).toContain("blocking the unchecked injected command")
  })
})
