import { describe, expect, test } from "bun:test"
import manifest from "../../../../package.json" with { type: "json" }
import { runCommandInProcess } from "../../../utils/test-utils.ts"
import { daemonCommand } from "../../daemon.ts"
import { diagnoseBunRuntime } from "./bun-runtime.ts"

describe("daemon Bun runtime", () => {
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
