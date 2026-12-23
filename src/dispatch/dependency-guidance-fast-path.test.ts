import { describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { neutralAgentEnv, useTempDir } from "../utils/test-utils.ts"
import { mergeDependencyGuidance } from "./dependency-guidance-fast-path.ts"

const temp = useTempDir("swiz-guidance-fallback-")
const guidance = {
  hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Recovery advice" },
}

describe("dependency guidance preservation", () => {
  test("keeps daemon feedback and distinct context, without duplicate advice", () => {
    const response = {
      decision: "block",
      reason: "Review this output",
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Other advice" },
    }
    const merged = mergeDependencyGuidance(response, guidance)
    expect(merged.decision).toBe("block")
    expect(merged.reason).toBe(response.reason)
    expect(merged.hookSpecificOutput.additionalContext).toBe("Other advice\n\nRecovery advice")
    expect(mergeDependencyGuidance(merged, guidance)).toBe(merged)
    expect(response.hookSpecificOutput.additionalContext).toBe("Other advice")
  })

  for (const [mode, agent] of [
    ["thin", "codex"],
    ["full", "codex"],
    ["thin", "cursor"],
    ["full", "cursor"],
    ["thin", "gemini"],
    ["full", "gemini"],
  ] as const) {
    test(`${mode} ${agent} dispatch preserves recovery advice across timeouts and an open circuit`, async () => {
      const directory = await temp.create()
      const cwd = join(directory, "repo")
      await mkdir(cwd)
      const init = Bun.spawn(["git", "init", cwd], { stdout: "ignore", stderr: "pipe" })
      const initError = await new Response(init.stderr).text()
      expect(await init.exited, initError).toBe(0)
      const entry = join(directory, "entry.ts")
      const bootstrap = join(import.meta.dir, "../commands/dispatch-bootstrap.ts")
      const full = join(import.meta.dir, "../commands/dispatch.ts")
      const eventNames = { codex: "PostToolUse", cursor: "postToolUse", gemini: "AfterTool" }
      const args = JSON.stringify(["--agent", agent, "postToolUse", eventNames[agent]])
      await Bun.write(
        entry,
        mode === "thin"
          ? `import { runThinDispatch } from ${JSON.stringify(bootstrap)}; await runThinDispatch(${args});`
          : `import { dispatchCommand } from ${JSON.stringify(full)}; await dispatchCommand.run(${args});`
      )
      let requests = 0
      const server = Bun.serve({
        port: 0,
        fetch() {
          requests++
          return new Response("Dispatch deadline exceeded", { status: 504 })
        },
      })
      try {
        // Two timeouts open the circuit. Each hook must still respect its own setting.
        const attempts = [
          { santa: false, disabled: false },
          { santa: true, disabled: false },
          { santa: false, disabled: false },
          { santa: false, disabled: true },
          { santa: true, disabled: false },
          { santa: true, disabled: true },
        ]
        for (const { santa, disabled } of attempts) {
          if (disabled) {
            await mkdir(join(cwd, ".swiz"), { recursive: true })
            const hook = santa ? "posttooluse-santa.ts" : "posttooluse-dependency-setup.ts"
            await Bun.write(
              join(cwd, ".swiz/config.json"),
              JSON.stringify({ disabledHooks: [hook] })
            )
          }
          const proc = Bun.spawn([process.execPath, entry], {
            cwd,
            stdin: new Blob([
              JSON.stringify({
                session_id: crypto.randomUUID(),
                cwd,
                tool_name: "Bash",
                tool_input: { command: "corepack pnpm@12.10.1 install --offline" },
                tool_response: santa
                  ? "Santa blocked the helper\nERR_PNPM_NO_OFFLINE_META"
                  : "ERR_PNPM_NO_OFFLINE_META Failed to resolve pinned package metadata",
              }),
            ]),
            stdout: "pipe",
            stderr: "pipe",
            env: neutralAgentEnv({
              HOME: directory,
              // The circuit marker is named after the port. In the shared temp folder, a later
              // run that gets the same port would start with this run's open circuit.
              TMPDIR: directory,
              SWIZ_DIRECT: "1",
              SWIZ_NO_DAEMON: "",
              SWIZ_DAEMON_PORT: String(server.port),
              SWIZ_CAPTURE_INCOMING: "0",
              AI_TEST_NO_BACKEND: "1",
            }),
          })
          const [out, err] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
          ])
          expect(await proc.exited, err).toBe(0)
          const wire = JSON.parse(out.trim())
          if (disabled) expect(wire).toEqual({})
          else {
            const advice =
              agent === "cursor"
                ? wire.additional_context
                : wire.hookSpecificOutput?.additionalContext
            expect(advice).toContain(santa ? "/fix-santa" : "registry-specific metadata")
            if (santa) expect(advice).not.toContain("registry-specific metadata")
          }
          expect(wire.hookSpecificOutput?.permissionDecision).toBeUndefined()
          expect(wire.decision).toBeUndefined()
          expect(wire.permission).toBeUndefined()
        }
        expect(requests).toBe(2)
      } finally {
        await server.stop(true)
      }
    }, 30_000)
  }
})
