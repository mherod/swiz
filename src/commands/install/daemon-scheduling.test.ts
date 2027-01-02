import { join } from "node:path"
import { expect, it } from "vitest"
import { buildDaemonLaunchAgentPlist } from "./daemon-helpers.ts"

const macTest = process.platform === "darwin" ? it : it.skip

it("runs the checkout's Bun ahead of any shell or Homebrew Bun", () => {
  const root = join(import.meta.dir, "../../..")
  const bin = join(root, "node_modules/.bin")
  const plist = buildDaemonLaunchAgentPlist(7943, root)
  expect(plist).toContain(`exec ${bin}/bun --use-system-ca run ${root}/index.ts daemon`)
  expect(plist).toContain(`<string>${bin}:`)
})

it("keeps the installing runtime for a distribution without development dependencies", () => {
  const plist = buildDaemonLaunchAgentPlist(7943, "/Applications/Swiz & Tools")
  expect(plist).toContain(`exec ${process.execPath} --use-system-ca run`)
  expect(plist).toContain("&apos;/Applications/Swiz &amp; Tools/index.ts&apos; daemon")
  expect(plist).toContain("<string>/Applications/Swiz &amp; Tools</string>")
})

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
