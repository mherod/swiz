import { describe, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import manifest from "../../../../package.json" with { type: "json" }
import { launchAgentRuntime } from "../../../launch-agents.ts"
import { runCommandInProcess, useTempDir } from "../../../utils/test-utils.ts"
import { daemonCommand } from "../../daemon.ts"
import { doctorCommand } from "../../doctor.ts"
import { bunRuntimeCheck, diagnoseBunRuntime } from "./bun-runtime.ts"
import { daemonLaunchAgentEnvCheck } from "./daemon-launch-agent-env.ts"

describe("daemon Bun runtime", () => {
  const temp = useTempDir("swiz-runtime-check-")
  const healthy = { installed: true, loaded: true, healthy: true } as const

  test("compares the live daemon with the CI pin, independently of the calling CLI", () => {
    const pin = manifest.devDependencies.bun
    const match = diagnoseBunRuntime({ ...healthy, bunVersion: pin })
    expect(match.status).toBe("pass")
    expect(match.detail).toContain(`daemon v${pin}`)

    const mismatch = diagnoseBunRuntime({ ...healthy, bunVersion: "0.0.1" })
    expect(mismatch.status).toBe("fail")
    expect(mismatch.detail).toContain("daemon v0.0.1")
    expect(mismatch.detail).toContain(`project v${pin}`)
    expect(mismatch.detail).toContain("swiz daemon --install")
  })

  test("does not substitute the CLI version when an older daemon omits its runtime", () => {
    const result = diagnoseBunRuntime({ ...healthy, bunVersion: null })
    expect(result.status).toBe("warn")
    expect(result.detail).toContain("daemon version unknown")
  })

  test("doctor completes the plist checks when launchctl is unavailable", async () => {
    const home = await temp.create()
    await Bun.write(
      join(home, "Library/LaunchAgents/com.swiz.daemon.plist"),
      "<plist><dict><key>EnvironmentVariables</key><dict><key>SWIZ_DIRECT</key><string>1</string></dict></dict></plist>"
    )
    using launchctl = spyOn(launchAgentRuntime, "run").mockRejectedValue(
      Object.assign(new Error("launchctl not found"), { code: "ENOENT" })
    )
    const result = await runCommandInProcess(doctorCommand, [], {
      cwd: home,
      env: { HOME: home },
      commandOptions: { allChecks: [bunRuntimeCheck, daemonLaunchAgentEnvCheck] },
    })
    expect(launchctl).toHaveBeenCalledWith(["launchctl", "list", "com.swiz.daemon"])
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stdout).toContain("daemon status unknown")
    expect(result.stdout).toContain("OPENROUTER_API_KEY missing")
    expect(result.stdout).not.toContain("Daemon notified")
  })

  test.each([
    { bunVersion: "0.0.1", expected: "v0.0.1" },
    { bunVersion: undefined, expected: "unknown" },
  ])("daemon status reports $expected from metrics", async ({ bunVersion, expected }) => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json({ bunVersion, uptimeHuman: "1s", totalDispatches: 0, byEvent: {} }),
    })
    try {
      const args = ["status", "--port", String(server.port)]
      const result = await runCommandInProcess(daemonCommand, args)
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain(`Daemon Bun: ${expected}`)
    } finally {
      await server.stop(true)
    }
  })

  test("distinguishes a missing installation from a stopped or unreachable service", () => {
    const missing = diagnoseBunRuntime({ installed: false, loaded: false, healthy: false })
    const stopped = diagnoseBunRuntime({ installed: true, loaded: false, healthy: false })
    const offline = diagnoseBunRuntime({ installed: true, loaded: true, healthy: false })
    for (const check of [missing, stopped, offline]) expect(check.status).toBe("warn")
    expect(missing.detail).toContain("not installed")
    expect(stopped.detail).toContain("not loaded")
    expect(offline.detail).toContain("unreachable")
  })
})
