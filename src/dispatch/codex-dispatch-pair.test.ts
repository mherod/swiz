import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { MIN_AVAILABLE_MEMORY_BYTES } from "../utils/available-memory.ts"
import { MIN_FREE_DISK_BYTES } from "../utils/disk-space.ts"
import { spawnWithTimeout } from "../utils/process-utils.ts"
import { neutralAgentEnv, useTempDir } from "../utils/test-utils.ts"

// PROCESS_CONTRACT_TEST: two independent Codex CLI hooks receive identical stdin.
const tmp = useTempDir("swiz-paired-dispatch-")
const indexPath = join(import.meta.dir, "../../index.ts")
const memoryPath = join(import.meta.dir, "../utils/available-memory.ts")
const diskPath = join(import.meta.dir, "../utils/disk-space.ts")

async function waitForPeer(cwd: string): Promise<void> {
  const deadline = performance.now() + 5_000
  while (performance.now() < deadline) {
    if ((await readdir(cwd)).some((name) => name.startsWith("swiz-codex-pair-"))) return
    await Bun.sleep(10)
  }
  throw new Error("Cached standalone dispatch did not start")
}

async function fixture(event: string, port: number) {
  const cwd = await tmp.create()
  const hookEvent = event[0]!.toUpperCase() + event.slice(1)
  const payload = {
    cwd,
    session_id: crypto.randomUUID(),
    turn_id: crypto.randomUUID(),
    hook_event_name: hookEvent,
    tool_name: "Bash",
    tool_input: { command: "bun run build" },
    ...(event === "permissionRequest" ? {} : { tool_use_id: crypto.randomUUID() }),
  }
  await Bun.write(join(cwd, ".codex/hooks.json"), '{"hooks":{}}')
  await Bun.write(
    join(cwd, ".codex/config.toml"),
    '[plugins."swiz-core@swiz-marketplace"]\nenabled = true\n'
  )
  const preload = join(cwd, "resources.ts")
  await Bun.write(
    preload,
    `import { spyOn } from "bun:test"
     import * as memory from ${JSON.stringify(memoryPath)}
     import * as disk from ${JSON.stringify(diskPath)}
     spyOn(disk, "getFreeDiskBytes").mockResolvedValue(${MIN_FREE_DISK_BYTES})
     spyOn(memory, "getAvailableMemoryBytes").mockImplementation(async () => {
       await Bun.write(process.env.SWIZ_PLUGIN ? "plugin-probe" : "standalone-probe", "read")
       return ${MIN_AVAILABLE_MEMORY_BYTES} - Number(process.env.LOW)
     })`
  )
  function run(plugin: boolean, low: boolean, input = payload) {
    const args = ["dispatch", "--agent", "codex", event, hookEvent]
    const command = [process.execPath, "--preload", preload, indexPath, ...args]
    return spawnWithTimeout(command, {
      cwd,
      stdin: JSON.stringify(input),
      timeoutMs: 12_000,
      env: neutralAgentEnv({
        HOME: cwd,
        TMPDIR: cwd,
        SWIZ_DIRECT: "1",
        SWIZ_PLUGIN: plugin ? "1" : "",
        SWIZ_CAPTURE_INCOMING: "0",
        SWIZ_NO_DAEMON: "",
        SWIZ_DAEMON_PORT: String(port),
        AI_TEST_NO_BACKEND: "1",
        LOW: low ? "1" : "0",
      }),
    })
  }
  return { cwd, run, payload }
}

test.each(["preToolUse", "permissionRequest"])(
  "%s emits only the plugin result for paired launches, including a denial",
  async (event) => {
    let requests = 0
    const server = Bun.serve({
      port: 0,
      fetch() {
        requests++
        return Response.json({ systemMessage: "checked" })
      },
    })
    try {
      for (const low of [true, false]) {
        const { cwd, run } = await fixture(event, server.port!)
        const cached = run(false, !low)
        await waitForPeer(cwd)
        const [first, second] = await Promise.all([cached, run(true, low)])
        expect(first.exitCode, first.stderr).toBe(0)
        expect(first.stdout).toBe("")
        expect(second.exitCode, second.stderr).toBe(0)
        expect(second.stdout).toContain(low ? "Low memory" : "checked")
        expect(await Bun.file(join(cwd, "plugin-probe")).exists()).toBe(true)
        expect(await Bun.file(join(cwd, "standalone-probe")).exists()).toBe(false)
        expect((await readdir(cwd)).some((name) => name.startsWith("swiz-codex-pair-"))).toBe(false)
      }
      expect(requests).toBe(1)
    } finally {
      await server.stop(true)
    }
  },
  25_000
)

test("a different request or a completed plugin call cannot authorize another launch", async () => {
  const { cwd, run, payload } = await fixture("preToolUse", 1)
  const previous = await run(true, true)
  expect(previous.stdout).toContain("Low memory")
  const cached = run(false, true)
  await waitForPeer(cwd)
  const different = { ...payload, tool_input: { command: "bun test" } }
  const [first, second] = await Promise.all([cached, run(true, true, different)])
  expect(first.stdout).toContain("Low memory")
  expect(second.stdout).toContain("Low memory")
  expect(await Bun.file(join(cwd, "standalone-probe")).exists()).toBe(true)
}, 20_000)
