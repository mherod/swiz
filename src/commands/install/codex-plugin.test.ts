import { expect, mock, spyOn, test } from "bun:test"
import { join } from "node:path"
import { getAgentSettingsPath } from "../../agent-paths.ts"
import { getAgent } from "../../agents.ts"
import * as runtime from "../../codex-hooks.ts"
import { buildPluginHooks } from "../../plugin-package.ts"
import { extractDispatchEvents } from "../../utils/config-commands.ts"
import { useTempDir } from "../../utils/test-utils.ts"
import { checkAgentConfigSync } from "../doctor/checks/agent-config-sync.ts"
import { installAgent } from "./agent-helpers.ts"
import { codexPluginEvents } from "./codex-plugin.ts"
import { mergeConfig } from "./config-helpers.ts"

const tmp = useTempDir("swiz-codex-plugin-")
const codex = getAgent("codex")!
const pluginId = "swiz-core@swiz-marketplace"
const pluginHooks = buildPluginHooks("codex").hooks

function plugin(eventName: string): runtime.DiscoveredCodexHook {
  const entry = pluginHooks[codex.eventMap[eventName]!]![0]!.hooks[0]!
  return {
    key: null,
    eventName,
    handlerType: "command",
    matcher: null,
    command: entry.command,
    timeoutSec: entry.timeout,
    statusMessage: null,
    sourcePath: "hooks/codex.json",
    source: "plugin",
    isManaged: false,
    pluginId,
    enabled: true,
    trustStatus: "trusted",
    currentHash: null,
  }
}

async function fixture(enabled = true) {
  const home = await tmp.create()
  const agent = { ...codex, settingsPath: getAgentSettingsPath("codex", home) }
  const config = join(home, ".codex/config.toml")
  await Bun.write(config, `[plugins."${pluginId}"]\nenabled = ${enabled}\n`)
  return { home, agent }
}

test("only equivalent, trusted global plugin handlers replace standalone events", async () => {
  const { agent, home } = await fixture()
  const pre = plugin("preToolUse")
  const discover = mock(async () => [pre])
  expect(await codexPluginEvents(agent, discover)).toEqual(new Set(["preToolUse"]))
  expect(discover).toHaveBeenCalledWith(home, home)
  for (const change of [
    { enabled: false },
    { trustStatus: "untrusted" },
    { trustStatus: null },
    { matcher: "Bash" },
    { source: "project" },
    { pluginId: "different-plugin" },
    { command: `echo ${pre.command}` },
    { handlerType: "prompt" },
    { timeoutSec: 1 },
    { eventName: "postToolUse" },
  ]) {
    expect(await codexPluginEvents(agent, async () => [{ ...pre, ...change }])).toEqual(new Set())
  }
  expect(await codexPluginEvents(agent, async () => null)).toBeNull()
  expect(await codexPluginEvents((await fixture(false)).agent, discover)).toEqual(new Set())
  expect(discover).toHaveBeenCalledTimes(1)
})

test("migration preserves other hooks, covers gaps and keeps the original backup", async () => {
  const { agent } = await fixture()
  const user = { matcher: "Write", hooks: [{ type: "command", command: "my-tool" }] }
  const hooks = mergeConfig(agent, { PreToolUse: [user] })
  const original = JSON.stringify({ hooks, keep: true })
  const file = Bun.file(agent.settingsPath)
  await Bun.write(file, original)
  const covered = ["preToolUse", "permissionRequest"]
  const active = spyOn(runtime, "discoverCodexHooks").mockResolvedValue(covered.map(plugin))
  const log = spyOn(console, "log").mockImplementation(() => {})
  try {
    expect((await checkAgentConfigSync(agent)).detail).toContain("duplicate plugin")
    await installAgent(agent, true)
    expect(await file.text()).toBe(original)
    await installAgent(agent, false)
    const migrated = await file.json()
    expect(migrated.keep).toBe(true)
    expect(migrated.hooks.PreToolUse).toEqual([user])
    expect(migrated.hooks.PermissionRequest).toBeUndefined()
    const remaining = extractDispatchEvents(migrated.hooks)
    expect(remaining.has("postToolUse")).toBe(true)
    for (const event of covered) expect(remaining.has(event)).toBe(false)
    expect(new Set([...remaining, ...covered])).toEqual(extractDispatchEvents(hooks))
    expect((await checkAgentConfigSync(agent)).status).toBe("pass")
    await installAgent(agent, false)
    active.mockResolvedValue(null)
    expect((await checkAgentConfigSync(agent)).detail).toContain("did not report")
    await installAgent(agent, false)
    expect(await file.json()).toEqual(migrated)
    expect(await Bun.file(`${agent.settingsPath}.bak`).text()).toBe(original)
    active.mockResolvedValue([])
    await installAgent(agent, false)
    expect((await file.json()).hooks).toEqual(hooks)
  } finally {
    active.mockRestore()
    log.mockRestore()
  }
}, 15_000)
