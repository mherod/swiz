import { describe, expect, test } from "bun:test"
import { evaluateLowDiskSpace } from "../../hooks/pretooluse-low-disk-space.ts"
import { toolHookInputSchema } from "../schemas.ts"
import { shellExecutions } from "./shell-execution.ts"

describe("execution signals at low disk space", () => {
  test.each([
    ["Bash", { command: "pnpm typecheck" }],
    ["PowerShell", { command: "& npm link" }],
    ["functions.exec_command", { cmd: "df -h", command: "pnpm build" }],
    ["mcp__service__run_command", { CommandLine: "pnpm run verify" }],
    ["custom_tool", { executable: "pnpm", args: ["exec", "tsc"] }],
    ["run_terminal_cmd", { argv: ["sh", "-c", "pnpm build"] }],
    ["Shell", { command: ["pnpm", null] }],
    ["exec", { code: "await tools.exec_command({cmd: name})" }],
    ["exec", { code: 'await tools.exec_command({cmd: "df -h" + more})' }],
    ["exec", { code: 'await tools.exec_command({cmd: "df -h".replace("df -h","pnpm build")})' }],
    ["exec", { code: 'await tools.exec_command({cmd: "df -h"}); await tools.exec_command(opts)' }],
    ["functions.exec", { input: 'await tools["exec_command"]({cmd:"pnpm build"})' }],
    ["functions.exec", { code: 'await tools[name]({cmd: "pnpm lint"})' }],
    ["functions.exec", { code: 'await eval(load("run"))("pnpm build")' }],
    ["functions.exec", { code: 'const s = ""; await tools.write_stdin({chars:"pnpm build\\n"})' }],
    ["exec", { code: 'const run = tools.exec_command; await run({cmd:"pnpm run build"})' }],
    ["exec", { code: 'const run = tools["exec_command"]; await run({cmd:"pnpm run build"})' }],
    ["exec", { code: 'const api = tools; await api.exec_command({cmd:"pnpm build"})' }],
    ["exec", { code: 'text(`exit ${await tools.exec_command({cmd:"pnpm build"})}`)' }],
    ["exec", { code: 'await tools?.exec_command({cmd:"pnpm build"})' }],
    ["exec", { code: 'await tools["exec_" + "command"]({cmd:"bun run typecheck"})' }],
    ["exec", { code: "await tools.exec_command({cmd:`df -h\\npnpm build`})" }],
    ["exec", { code: 'await tools[`exec_${action}`]({cmd:"bun run build"})' }],
    ["exec", { code: 'await tools["exec_\\u0063ommand"]({cmd:"bun run build"})' }],
    ["exec", { code: 'const send = tools.write_stdin; await send({chars:"pnpm link\\n"})' }],
    ["exec", { code: 'await tools.exec_command({cmd:"df -h",shell:"./build.sh"})' }],
    ["mcp__host__runner", { script: "pnpm build" }],
    ["mcp__host__runner", { program: "bun", args: ["link"] }],
    ["functions.exec_command", { cmd: "df -h", shell: "./project-shell" }],
    ["functions.write_stdin", { chars: "\n" }],
    ["write_stdin", { chars: "pnpm build\n" }],
  ] as const)("checks %s launches", async (tool_name, tool_input) => {
    const result = await evaluateLowDiskSpace(
      toolHookInputSchema.parse({ tool_name, tool_input }),
      () => Promise.resolve(1)
    )
    expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
  })

  test.each([
    ["TaskCreate", { command: "pnpm build" }],
    ["mcp__swiz__TaskUpdate", { command: "npm link" }],
    ["Read", { command: "pnpm typecheck" }],
    ["Write", { content: "pnpm lint" }],
    ["TaskUpdate", { script: "pnpm build" }],
    ["exec", { code: 'text(`tools.exec_command({cmd:"bun run build"})`)' }],
    ["exec", { code: 'await tools["mcp__swiz__TaskUpdate"]({script:"pnpm build"})' }],
    ["functions.write_stdin", { chars: "" }],
    ["write_stdin", { chars: "\u0003" }],
    ["exec", { code: 'await tools.write_stdin({session_id:1,chars:""})' }],
    ["exec", { code: 'await tools.write_stdin({session_id:1,chars:"\\u0003"})' }],
    ["exec", { code: 'await tools.write_stdin({session_id:1,chars:"\\u0004"})' }],
    ["functions.exec", { code: 'text("tools.exec_command({cmd: build})")' }],
    ["functions.exec", { code: 'await tools.mcp__swiz__TaskCreate({subject:"Review " + name})' }],
  ] as const)("does not infer a launch from %s data", (tool_name, tool_input) => {
    expect(shellExecutions({ tool_name, tool_input })).toEqual([])
  })

  test.each([
    { tool_name: "functions.exec_command", tool_input: { cmd: "df -h", shell: "/bin/zsh" } },
    { tool_name: "exec", tool_input: { code: 'await tools["exec_command"]({cmd:"du -sh dist"})' } },
    { tool_name: "exec", tool_input: { code: "await tools.exec_command({cmd:`df -h`})" } },
    {
      tool_name: "exec",
      tool_input: { code: 'await tools.exec_command({cmd:"pnpm cache prune"})' },
    },
  ])("preserves a direct recovery command under pressure: %o", async (payload) => {
    expect(shellExecutions(payload)).toHaveLength(1)
    expect(await evaluateLowDiskSpace(toolHookInputSchema.parse(payload), async () => 1)).toEqual(
      {}
    )
  })

  test("recognizes command-bearing objects independently of a known alias", () => {
    expect(
      shellExecutions({
        toolName: "runner",
        toolInput: { executable: "pnpm", args: ["run", "build"], Cwd: "/work" },
      })
    ).toEqual([{ command: "pnpm run build", workdir: "/work" }])
  })

  test.each([
    'const cmd = "./verify"; await tools.exec_command({cmd,workdir:"/small"})',
    'await tools.mcp__fixture__runner({CommandLine:"npm link",Cwd:"/small"})',
  ])("keeps workdir for %s", async (code) => {
    const result = await evaluateLowDiskSpace({ tool_name: "exec", tool_input: { code } }, (dir) =>
      Promise.resolve(dir === "/small" ? 1 : 10 * 1024 ** 3)
    )
    expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
  })
})
