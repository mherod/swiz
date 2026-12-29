import { describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { basename, join } from "node:path"
import { swizDaemonCircuitPath } from "../temp-paths.ts"
import { neutralAgentEnv, runGit, useTempDir } from "../utils/test-utils.ts"

// PROCESS_CONTRACT_TEST: both CLI entry points must deny before contacting a hung daemon.
const tmp = useTempDir("swiz-registry-fast-path-")
const indexPath = join(process.cwd(), "index.ts")

interface Scenario {
  name: string
  command: string
  deny: boolean
  circuitOpen?: boolean
  noRepo?: boolean
  disabled?: "global" | "project"
  subagent?: boolean
  enforceSubagent?: boolean
  event?: string
}

const scenarios: Scenario[] = [
  { name: "npx with a hung daemon", command: "npx cowsay", deny: true },
  {
    name: "pnpm dlx with an open circuit",
    command: "pnpm dlx cowsay",
    deny: true,
    circuitOpen: true,
  },
  { name: "bunx with an open circuit", command: "bunx cowsay", deny: true, circuitOpen: true },
  { name: "ordinary installs", command: "pnpm add lodash", deny: true },
  {
    name: "version-pinned Corepack",
    command: "corepack pnpm@12.10.1 install --lockfile-only",
    deny: true,
  },
  {
    name: "child registry flag",
    command: "npx cowsay --registry=https://registry.example",
    deny: true,
  },
  {
    name: "explicit registry",
    command: "npx --registry=https://registry.example cowsay",
    deny: false,
  },
  { name: "offline runner", command: "pnpm --offline dlx cowsay", deny: false },
  { name: "local-only runner", command: "bunx --no-install cowsay", deny: false },
  { name: "global disable", command: "npx cowsay", deny: false, disabled: "global" },
  { name: "project disable", command: "npx cowsay", deny: false, disabled: "project" },
  { name: "outside a repository", command: "npx cowsay", deny: false, noRepo: true },
  { name: "relaxed subagent", command: "npx cowsay", deny: false, subagent: true },
  {
    name: "enforced subagent",
    command: "npx cowsay",
    deny: true,
    subagent: true,
    enforceSubagent: true,
  },
  { name: "non-pretool event", command: "npx cowsay", deny: false, event: "postToolUse" },
]

async function fixture(scenario: Scenario) {
  const cwd = await tmp.create()
  if (!scenario.noRepo) await runGit(cwd, ["init"])
  await mkdir(join(cwd, ".swiz"))
  const settings: Record<string, unknown> = {}
  if (scenario.disabled === "global") settings.disabledHooks = ["pretooluse-install-registry.ts"]
  if (scenario.enforceSubagent) settings.relaxSubagentHooks = false
  await Bun.write(join(cwd, ".swiz", "settings.json"), JSON.stringify(settings))
  if (scenario.disabled === "project") {
    await Bun.write(
      join(cwd, ".swiz", "config.json"),
      JSON.stringify({ disabledHooks: ["pretooluse-install-registry.ts"] })
    )
  }
  return cwd
}

for (const entry of ["thin", "full"] as const) {
  describe(`${entry} registry preflight`, () => {
    test.each(scenarios)(
      "$name",
      async (scenario) => {
        const cwd = await fixture(scenario)
        let requests = 0
        const server = Bun.serve({
          port: 0,
          fetch: () => {
            requests++
            return scenario.deny
              ? new Promise<Response>(() => {})
              : Response.json({ systemMessage: "daemon reached" })
          },
        })
        try {
          if (scenario.circuitOpen) {
            await Bun.write(
              join(cwd, basename(swizDaemonCircuitPath(server.port!))),
              String(Date.now())
            )
          }
          const fullEntry = join(cwd, "dispatch-entry.ts")
          if (entry === "full") {
            const modulePath = JSON.stringify(join(import.meta.dir, "../commands/dispatch.ts"))
            await Bun.write(
              fullEntry,
              [
                `import { dispatchCommand } from ${modulePath}`,
                "await dispatchCommand.run(process.argv.slice(2))",
              ].join("\n")
            )
          }
          const event = scenario.event ?? "preToolUse"
          const proc = Bun.spawn(
            [
              "bun",
              ...(entry === "thin" ? [indexPath, "dispatch"] : [fullEntry]),
              "--agent",
              "codex",
              event,
              event === "preToolUse" ? "PreToolUse" : "PostToolUse",
            ],
            {
              cwd,
              env: neutralAgentEnv({
                HOME: cwd,
                TMPDIR: cwd,
                SWIZ_DIRECT: "1",
                SWIZ_NO_DAEMON: "",
                SWIZ_DAEMON_PORT: String(server.port),
                SWIZ_DAEMON_CIRCUIT: "1",
                SWIZ_CAPTURE_INCOMING: "0",
                AI_TEST_NO_BACKEND: "1",
              }),
              stdin: new Blob([
                JSON.stringify({
                  cwd,
                  session_id: crypto.randomUUID(),
                  tool_name: "Bash",
                  ...(scenario.subagent ? { agent_id: "test-subagent" } : {}),
                  tool_input: { command: scenario.command },
                }),
              ]),
              stdout: "pipe",
              stderr: "pipe",
              timeout: 15_000,
            }
          )
          const [stdout, stderr] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
          ])
          expect(await proc.exited).toBe(0)
          const response = JSON.parse(stdout.trim())
          if (scenario.deny) {
            expect(response.hookSpecificOutput?.permissionDecision).toBe("deny")
            expect(response.hookSpecificOutput.permissionDecisionReason).toContain(
              "package runners"
            )
            expect(response.hookSpecificOutput.permissionDecisionReason).toContain(
              "gh issue create --repo mherod/swiz"
            )
            expect(response.decision).toBe("block")
            expect(requests).toBe(0)
            expect(stderr).not.toContain("allowing without local re-run")
          } else {
            expect(response.systemMessage).toBe("daemon reached")
            expect(requests).toBe(1)
          }
        } finally {
          await server.stop(true)
        }
      },
      20_000
    )
  })
}
