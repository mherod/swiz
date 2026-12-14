import { expect, it } from "vitest"
import { buildDaemonLaunchAgentPlist } from "./daemon-helpers.ts"

const macTest = process.platform === "darwin" ? it : it.skip

it("uses system trust in launchd without persisting a caller's broker or trust overrides", () => {
  const plist = buildDaemonLaunchAgentPlist(7943)
  expect(plist).toContain(" --use-system-ca run ")
  expect(plist).not.toMatch(/<key>(?:CODEX_.*|\w*PROXY|SSL_CERT_.*|NODE_.*|GIT_SSL_.*)<\/key>/i)
})

macTest("installs app-critical scheduling without changing daemon lifecycle", () => {
  const result = Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", "--", "-"], {
    stdin: Buffer.from(buildDaemonLaunchAgentPlist(7943)),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 5000,
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const plist = JSON.parse(result.stdout.toString())
  expect(plist.ProcessType).toBe("Interactive")
  expect(plist.Label).toBe("com.swiz.daemon")
  expect(plist.KeepAlive).toBe(true)
  expect(plist.RunAtLoad).toBe(true)
  expect(plist.ThrottleInterval).toBe(5)
  expect(plist.ProgramArguments[0]).toBe("/bin/sh")
  expect(plist.ProgramArguments[2]).toContain("daemon --port 7943")
  expect(plist.EnvironmentVariables.SWIZ_DIRECT).toBe("1")
})
