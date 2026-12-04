import { expect, test } from "bun:test"
import { join } from "node:path"
import { useTempDir } from "../utils/test-utils.ts"

// PROCESS_CONTRACT_TEST: a fresh CLI must recover using only the daemon's decision.
const temp = useTempDir("swiz-identity-recovery-")
const index = join(import.meta.dir, "../../index.ts")
const command =
  "sh /fixture/github-delivery.sh gh issue view 251 --repo mherod/resect --json title,state"

test("an identity-checked retry reaches a recovered daemon while the circuit is open", async () => {
  const dir = await temp.create()
  const requests: string[] = []
  let ready = false
  let deny = false
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      requests.push(`${req.method} ${path}`)
      if (path === "/health") {
        return new Response(null, {
          status: ready ? 200 : 503,
          headers: { "x-swiz-daemon-pid": String(process.pid) },
        })
      }
      if (path !== "/dispatch") return new Response(null, { status: 404 })
      const payload = await req.json()
      if (payload.tool_input.command !== command) return new Response(null, { status: 400 })
      return Response.json(
        deny
          ? {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: "Fixture account mismatch",
              },
            }
          : { systemMessage: "Fixture identity check completed" }
      )
    },
  })
  const marker = Bun.file(join(dir, `swiz-daemon-circuit-${server.port}`))
  try {
    for (const state of ["recovered", "denied", "offline"]) {
      ready = state !== "offline"
      deny = state === "denied"
      requests.length = 0
      await Bun.write(marker, JSON.stringify({ openedAt: Date.now(), consecutiveTimeouts: 2 }))
      const child = Bun.spawn(
        [process.execPath, index, "dispatch", "preToolUse", "PreToolUse", "--agent", "codex"],
        {
          cwd: dir,
          env: {
            ...process.env,
            HOME: dir,
            TMPDIR: dir,
            SWIZ_DIRECT: "1",
            SWIZ_NO_DAEMON: "",
            SWIZ_DAEMON_CIRCUIT: "1",
            SWIZ_DAEMON_PORT: String(server.port),
            AI_TEST_NO_BACKEND: "1",
          },
          stdin: new Blob([
            JSON.stringify({
              session_id: crypto.randomUUID(),
              cwd: dir,
              tool_name: "Bash",
              tool_input: { command },
            }),
          ]),
          stdout: "pipe",
          stderr: "pipe",
        }
      )
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(code, stderr).toBe(0)
      const response = JSON.parse(stdout.trim())
      expect(requests, stdout).toEqual(
        ready ? ["HEAD /health", "POST /dispatch"] : ["HEAD /health"]
      )
      expect((await marker.json()).openedAt === 0).toBe(ready)
      if (state === "recovered") {
        expect(response.systemMessage).toBe("Fixture identity check completed")
      } else if (state === "denied") {
        expect(response.hookSpecificOutput.permissionDecision).toBe("deny")
        expect(response.hookSpecificOutput.permissionDecisionReason).toContain(
          "Fixture account mismatch"
        )
      } else {
        expect(response.hookSpecificOutput.permissionDecision).not.toBe("deny")
        expect(response.hookSpecificOutput.additionalContext).toContain("fail-open")
        expect(response.hookSpecificOutput.additionalContext).toContain("swiz daemon status")
      }
    }
  } finally {
    await server.stop(true)
  }
}, 15_000)
