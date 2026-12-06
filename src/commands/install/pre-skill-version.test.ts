import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmod } from "node:fs/promises"
import { join } from "node:path"
import { getAgent } from "../../agents.ts"
import { useTempDir } from "../../utils/test-utils.ts"
import { replaceAgentHooksWithSwiz } from "../doctor/aggressive.ts"
import { installAgent } from "./agent-helpers.ts"
import { mergeConfig } from "./config-helpers.ts"

const temp = useTempDir("swiz-pre-skill-install-")
const claude = getAgent("claude")!
const native = "PreSkillShellCommand"
const managed = {
  type: "command",
  command: "swiz dispatch --agent claude preSkillShellCommand PreSkillShellCommand",
  onFailure: "block",
}
const user = { type: "command", command: "my-skill-policy", timeout: 7, onFailure: "block" }
const existing = { [native]: [{ matcher: "Bash", hooks: [managed, user] }] }
let output: ReturnType<typeof spyOn<typeof console, "log">> | undefined

afterEach(() => output?.mockRestore())

async function fixture(version?: string) {
  const home = await temp.create()
  const binary = join(home, "claude-version")
  if (version) {
    await Bun.write(binary, `#!/bin/sh\nprintf '%s\\n' '${version} (Claude Code)'\n`)
    await chmod(binary, 0o755)
  }
  const agent = { ...claude, binary, settingsPath: join(home, ".claude", "settings.json") }
  await Bun.write(agent.settingsPath, JSON.stringify({ hooks: existing, userSetting: true }))
  return { home, agent }
}

describe("PreSkill installation version gate", () => {
  test("supported version installs one synchronous fail-closed handler", async () => {
    const { agent } = await fixture("2.1.332")
    output = spyOn(console, "log").mockImplementation(() => {})
    await installAgent(agent, false)
    const saved = await Bun.file(agent.settingsPath).json()
    expect(saved.hooks[native]).toHaveLength(2)
    expect(saved.hooks[native][0]).toEqual({ matcher: "Bash", hooks: [user] })
    expect(saved.hooks[native][1]).toMatchObject({
      matcher: "Bash|PowerShell",
      hooks: [{ type: "command", timeout: 11, onFailure: "block" }],
    })
    expect(saved.hooks[native][1].hooks[0].command).toContain("|| exit 1;")
    expect(saved.hooks[native][1].hooks[0].async).toBeUndefined()
    expect(saved.requiredMinimumVersion).toBeUndefined()
    const before = await Bun.file(agent.settingsPath).text()
    await installAgent(agent, false)
    expect(await Bun.file(agent.settingsPath).text()).toBe(before)
  })

  test("unknown version preserves existing groups exactly and installs ordinary hooks", () => {
    const merged = mergeConfig(claude, existing, { preSkillShellCommand: "unknown" })
    expect(merged[native]).toEqual(existing[native])
    expect(merged.PreToolUse?.length).toBeGreaterThan(0)
    expect(mergeConfig(claude, merged, { preSkillShellCommand: "unknown" })).toEqual(merged)
  })

  test("older version removes only managed PreSkill handlers", () => {
    const merged = mergeConfig(claude, existing, { preSkillShellCommand: "unsupported" })
    expect(merged[native]).toEqual([{ matcher: "Bash", hooks: [user] }])
    expect(merged.PreToolUse?.length).toBeGreaterThan(0)
  })

  test("installation warns and preserves entries when the CLI is absent", async () => {
    const { agent } = await fixture()
    output = spyOn(console, "log").mockImplementation(() => {})
    await installAgent(agent, false)
    const saved = await Bun.file(agent.settingsPath).json()
    expect(saved.hooks[native]).toEqual(existing[native])
    expect(saved.userSetting).toBe(true)
    expect(await Bun.file(`${agent.settingsPath}.bak`).exists()).toBe(true)
    expect(output.mock.calls.flat().join("\n")).toContain("Could not verify the CLI version")
  })

  test("installation detects an older CLI before updating settings", async () => {
    const { agent } = await fixture("2.1.331")
    output = spyOn(console, "log").mockImplementation(() => {})
    await installAgent(agent, false)
    const saved = await Bun.file(agent.settingsPath).json()
    expect(saved.hooks[native]).toEqual([{ matcher: "Bash", hooks: [user] }])
    expect(output.mock.calls.flat().join("\n")).toContain("Found 2.1.331")
  })

  test("aggressive repair leaves every Claude layer intact when version is unknown", async () => {
    const { home, agent } = await fixture()
    const cwd = join(home, "project")
    const projectSettings = join(cwd, ".claude", "settings.json")
    await Bun.write(projectSettings, JSON.stringify({ hooks: existing }))
    const before = await Bun.file(agent.settingsPath).text()
    const projectBefore = await Bun.file(projectSettings).text()
    const [replacement] = await replaceAgentHooksWithSwiz([agent], home, { cwd })
    expect(replacement?.cleanedSourceCount).toBe(0)
    expect(replacement?.compatibilityWarning).toContain("Hook replacement skipped")
    expect(await Bun.file(agent.settingsPath).text()).toBe(before)
    expect(await Bun.file(projectSettings).text()).toBe(projectBefore)
    expect(await Bun.file(`${agent.settingsPath}.bak`).exists()).toBe(false)
  })
})
