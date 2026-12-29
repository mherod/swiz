import { expect, test } from "bun:test"
import { join } from "node:path"
import { MIN_AVAILABLE_MEMORY_BYTES } from "../utils/available-memory.ts"
import { MIN_FREE_DISK_BYTES } from "../utils/disk-space.ts"
import { spawnWithTimeout } from "../utils/process-utils.ts"
import { neutralAgentEnv, useTempDir } from "../utils/test-utils.ts"

// PROCESS_CONTRACT_TEST: exercise native denials before either CLI calls the daemon.
const tmp = useTempDir("swiz-disk-fast-path-")
const indexPath = join(import.meta.dir, "../../index.ts")
const dispatchPath = join(import.meta.dir, "../commands/dispatch.ts")
const hookPath = join(import.meta.dir, "../../hooks/pretooluse-low-disk-space.ts")
const memoryPath = join(import.meta.dir, "../utils/available-memory.ts")
const batteryPath = join(import.meta.dir, "../utils/battery-level.ts")
const reliefPath = join(import.meta.dir, "../utils/disk-relief.ts")

interface Scenario {
  name: string
  tool?: string
  agent?: string
  event?: string
  alias?: string
  input?: Record<string, unknown>
  full?: boolean
  disabled?: boolean
  failure?: boolean
  sessionLow?: boolean
  free?: number
  ram?: number | null
  deny?: boolean
  denyOnLowRam?: boolean
  battery?: number | null
  batteryDisabled?: boolean
}

const scenarios: Scenario[] = [
  { name: "thin dispatch", deny: true },
  { name: "full dispatch", deny: true, full: true },
  {
    name: "injected skill command",
    agent: "claude",
    event: "preSkillShellCommand",
    tool: "PowerShell",
    input: { command: "bun run build", workdir: "target" },
    deny: true,
  },
  { name: "Codex permission", event: "permissionRequest", deny: true },
  {
    name: "Claude monitor permission",
    agent: "claude",
    event: "permissionRequest",
    tool: "Monitor",
    input: { command: "bun run build", workdir: "target" },
    deny: true,
  },
  {
    name: "Cursor shell alias",
    agent: "cursor",
    alias: "beforeShellExecution",
    tool: "Shell",
    input: { command: "bun run typecheck", workdir: "target" },
    deny: true,
  },
  {
    name: "code mode checks the nested workdir",
    deny: true,
    tool: "functions.exec",
    input: { code: 'await tools.exec_command({ cmd: "bun run build", workdir: "target" })' },
  },
  {
    name: "package manager selects a different volume",
    tool: "Bash",
    input: { command: "bun --cwd target run build" },
    deny: true,
  },
  {
    name: "command-bearing MCP tool",
    tool: "mcp__fixture__runner",
    input: { CommandLine: "bun run build", Cwd: "target" },
    deny: true,
  },
  {
    name: "terminal input",
    tool: "functions.write_stdin",
    input: { chars: "bun run typecheck\n" },
    sessionLow: true,
    deny: true,
  },
  {
    name: "direct argv",
    deny: true,
    input: { command: ["bun", "run", "build"], workdir: "target" },
  },
  {
    name: "shell argv",
    deny: true,
    input: { command: ["/bin/zsh", "-lc", "df -h && bun run typecheck"], workdir: "target" },
  },
  {
    name: "literal argv",
    input: { command: ["printf", "$(bun run typecheck)"], workdir: "target" },
  },
  { name: "exactly at minimum", free: MIN_FREE_DISK_BYTES },
  { name: "disk recovery", input: { cmd: "df -h && du -sh dist", workdir: "target" } },
  { name: "project disable", disabled: true },
  { name: "disabled permission guard", event: "permissionRequest", disabled: true },
  { name: "evaluator failure", failure: true, deny: true },
  { name: "disabled guard on evaluator failure", failure: true, disabled: true },
  { name: "empty shell input on a healthy session volume", input: {}, denyOnLowRam: true },
  { name: "task creation", tool: "TaskCreate", input: {}, sessionLow: true },
  { name: "task updates", tool: "TaskUpdate", input: {}, sessionLow: true },
  { name: "completed command", event: "postToolUse" },
]

function assertDenial(response: Record<string, any>, event: string, reason: string, limit: string) {
  const specific = response.hookSpecificOutput
  if (event === "PermissionRequest") {
    expect(specific.hookEventName).toBe(event)
    expect(specific.decision.behavior).toBe("deny")
    expect(specific.decision.message).toContain(limit)
    expect(specific.decision.message).toContain(reason)
    expect(specific.permissionDecision).toBeUndefined()
  } else if (event === "beforeShellExecution") {
    expect(response.permission).toBe("deny")
    expect(response.agent_message).toContain(limit)
    expect(response.agent_message).toContain(reason)
  } else {
    if (event === "PreToolUse") expect(response.decision).toBe("block")
    expect(specific.hookEventName).toBe(event)
    expect(specific.permissionDecision).toBe("deny")
    expect(specific.permissionDecisionReason).toContain(limit)
    expect(specific.permissionDecisionReason).toContain(reason)
    expect(specific.permissionDecisionReason).not.toContain("could not complete")
  }
}

// Replay the same launch forms with healthy filesystems and only RAM below the minimum.
const memoryScenarios: Scenario[] = scenarios
  .filter((scenario) => !scenario.failure && scenario.free === undefined)
  .map((scenario) => ({
    ...scenario,
    name: `low RAM — ${scenario.name}`,
    free: MIN_FREE_DISK_BYTES,
    ram: MIN_AVAILABLE_MEMORY_BYTES - 1,
    deny: scenario.deny || scenario.denyOnLowRam,
  }))
memoryScenarios.push({
  name: "unavailable RAM reading",
  free: MIN_FREE_DISK_BYTES,
  ram: null,
  deny: true,
})

async function fixture(scenario: Scenario) {
  const cwd = await tmp.create()
  const preload = join(cwd, "disk.ts")
  const free = scenario.free ?? MIN_FREE_DISK_BYTES - 1
  // By default only the tool's target is low. Test that the session volume cannot mask it.
  const sessionFree = scenario.sessionLow ? free : MIN_FREE_DISK_BYTES
  await Bun.write(
    preload,
    `import { spyOn } from "bun:test"
     import * as fs from "node:fs/promises"
     import * as memory from ${JSON.stringify(memoryPath)}
     import * as power from ${JSON.stringify(batteryPath)}
     import * as relief from ${JSON.stringify(reliefPath)}
     spyOn(power, "getBatteryLevel").mockResolvedValue(${scenario.battery === undefined ? 100 : scenario.battery})
     spyOn(memory, "getAvailableMemoryBytes").mockResolvedValue(${
       scenario.ram === undefined ? MIN_AVAILABLE_MEMORY_BYTES : scenario.ram
     })
     spyOn(relief, "withDiskRelief").mockImplementation(async output => {
       await Bun.write(${JSON.stringify(join(cwd, "relief"))}, "")
       const specific = output.hookSpecificOutput
       const permissionDecisionReason = "cleanup note. " + specific.permissionDecisionReason
       return { ...output, hookSpecificOutput: { ...specific, permissionDecisionReason } }
     })
     spyOn(fs, "statfs").mockImplementation(async dir => ({
       bavail: dir === ${JSON.stringify(join(cwd, "target"))} ? ${free} : ${sessionFree},
       bsize: 1,
     }))
     if (${!!scenario.failure}) {
       const hook = await import(${JSON.stringify(hookPath)})
       spyOn(hook, "evaluateLowDiskSpace").mockRejectedValue(new Error("simulated failure"))
     }`
  )
  if (scenario.disabled || scenario.batteryDisabled) {
    await Bun.write(
      join(cwd, ".swiz/config.json"),
      JSON.stringify({
        disabledHooks: [
          scenario.batteryDisabled ? "pretooluse-low-battery.ts" : "pretooluse-low-disk-space.ts",
        ],
      })
    )
  }
  const full = join(cwd, "full.ts")
  if (scenario.full) {
    await Bun.write(
      full,
      `import { dispatchCommand } from ${JSON.stringify(dispatchPath)}
       await dispatchCommand.run(process.argv.slice(2))`
    )
  }
  return { cwd, preload, entry: scenario.full ? [full] : [indexPath, "dispatch"] }
}

const batteryScenarios: Scenario[] = [
  { name: "low battery before thin dispatch", battery: 9, deny: true },
  { name: "low battery before full dispatch", full: true, battery: 0, deny: true },
  { name: "low battery with disk guard disabled", disabled: true, battery: 9, deny: true },
  { name: "low battery with battery guard disabled", batteryDisabled: true, battery: 9 },
  { name: "battery at minimum", battery: 10 },
  { name: "unavailable battery", battery: null },
  { name: "low battery permits dev servers", battery: 9, input: { cmd: "bun run dev" } },
  { name: "battery check does not run after a tool", battery: 9, event: "postToolUse" },
  {
    name: "low battery in a nested command",
    battery: 9,
    tool: "functions.exec",
    input: { code: 'await tools.exec_command({cmd:"bun link && bun run build"})' },
    deny: true,
  },
  {
    name: "low battery in a Cursor shell",
    battery: 8,
    agent: "cursor",
    alias: "beforeShellExecution",
    tool: "Shell",
    input: { command: "bun run lint" },
    deny: true,
  },
]
const cases = [
  ...scenarios,
  ...memoryScenarios,
  ...batteryScenarios.map((s) => ({ ...s, free: MIN_FREE_DISK_BYTES })),
]
test.each(cases)(
  "resource preflight — $name",
  async (scenario) => {
    const { cwd, preload, entry } = await fixture(scenario)
    let requests = 0
    const canonical = scenario.event ?? "preToolUse"
    const event = scenario.alias ?? canonical[0]!.toUpperCase() + canonical.slice(1)
    const skill = canonical === "preSkillShellCommand"
    const server = Bun.serve({
      port: 0,
      fetch() {
        requests++
        return Response.json({
          systemMessage: "daemon reached",
          ...(skill ? { hookSpecificOutput: { hookEventName: event } } : {}),
        })
      },
    })
    try {
      const agent = scenario.agent ?? "codex"
      const result = await spawnWithTimeout(
        ["bun", "--preload", preload, ...entry, "--agent", agent, canonical, event],
        {
          cwd,
          timeoutMs: 15_000,
          env: neutralAgentEnv({
            HOME: cwd,
            TMPDIR: cwd,
            SWIZ_DIRECT: "1",
            SWIZ_NO_DAEMON: "",
            SWIZ_DAEMON_PORT: String(server.port),
            SWIZ_CAPTURE_INCOMING: "0",
            AI_TEST_NO_BACKEND: "1",
          }),
          stdin: JSON.stringify({
            cwd,
            session_id: crypto.randomUUID(),
            agent_id: "test-subagent",
            hook_event_name: event,
            tool_use_id: crypto.randomUUID(),
            ...(skill
              ? { command_name: "fixture", command_source: "skill", invoked_by: "user" }
              : {}),
            tool_name: scenario.tool ?? "functions.exec_command",
            tool_input: scenario.input ?? { cmd: "bun run typecheck", workdir: "target" },
          }),
        }
      )
      expect(result.exitCode, result.stderr).toBe(0)
      const response = JSON.parse(result.stdout)
      // Cleanup is only considered for a denial that an enabled resource guard delivers.
      const guarded = !!scenario.deny && scenario.battery === undefined
      expect(await Bun.file(join(cwd, "relief")).exists()).toBe(guarded)
      if (guarded) assertDenial(response, event, "cleanup note", "")
      if (scenario.deny) {
        expect(requests).toBe(0)
        if (scenario.battery !== undefined) {
          assertDenial(response, event, "Low battery", "10%")
          expect(JSON.stringify(response)).not.toContain("Do not try to stop")
          return
        }
        const ram = scenario.ram !== undefined
        const shortage = ram ? "Low memory" : "Low disk space"
        const reason = scenario.failure || scenario.ram === null ? "could not verify" : shortage
        assertDenial(response, event, reason, ram ? "2 GiB" : "5 GiB")
      } else {
        expect(requests).toBe(1)
        expect(response.systemMessage).toBe("daemon reached")
      }
    } finally {
      await server.stop(true)
    }
  },
  20_000
)
