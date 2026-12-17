import { dirname, join } from "node:path"
import type { AgentDef } from "../../agents.ts"
import { type DiscoveredCodexHook, discoverCodexHooks } from "../../codex-hooks.ts"

const PLUGIN_ID = "swiz-core@swiz-marketplace"
export const CODEX_DISCOVERY_WARNING =
  "Codex did not report active hooks. Check /hooks and retry swiz install --codex --hooks-only."

/** A project-local plugin must never displace a global hook in other projects. */
export async function codexPluginEnabled(directory: string): Promise<boolean> {
  try {
    const text = await Bun.file(join(directory, "config.toml")).text()
    const config = Bun.TOML.parse(text) as { plugins?: Record<string, { enabled?: unknown }> }
    return config.plugins?.[PLUGIN_ID]?.enabled === true
  } catch {
    return false
  }
}

function trustedPluginCommand(hook: DiscoveredCodexHook): boolean {
  return (
    hook.source === "plugin" &&
    hook.pluginId === PLUGIN_ID &&
    hook.enabled &&
    hook.trustStatus === "trusted" &&
    hook.handlerType === "command" &&
    hook.matcher === null
  )
}

/** Ask Codex for effective trust at user scope. An installed plugin, a trust
 * hash on disk or a matcher covering only some tools is insufficient.
 * A missing response differs from a confirmed empty list. In that case,
 * don't recreate registrations that a previous migration removed. */
export async function codexPluginEvents(
  agent: AgentDef,
  discover = discoverCodexHooks
): Promise<Set<string> | null> {
  const events = new Set<string>()
  if (agent.id !== "codex") return events
  const directory = dirname(agent.settingsPath)
  if (!(await codexPluginEnabled(directory))) return events
  const home = dirname(directory)
  const active = await discover(home, home)
  if (!active) return null

  // Use the packaged command contract, including the plugin marker that
  // prevents SessionStart from reinstalling a standalone dispatcher.
  const { buildPluginHooks } = await import("../../plugin-package.ts")
  const expected = buildPluginHooks("codex").hooks
  for (const [event, name] of Object.entries(agent.eventMap)) {
    const handler = expected[name]?.[0]?.hooks[0]
    if (!handler) continue
    const match = active.some(
      (hook) =>
        hook.eventName === event &&
        trustedPluginCommand(hook) &&
        hook.command === handler.command &&
        hook.timeoutSec === handler.timeout
    )
    if (match) events.add(event)
  }
  return events
}
