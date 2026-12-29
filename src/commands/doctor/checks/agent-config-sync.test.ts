import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentDef } from "../../../agents.ts"
import { manifest } from "../../../manifest.ts"
import { checkAgentConfigSync as checkAgentConfigSyncImpl } from "./agent-config-sync.ts"

const checkAgentConfigSync = (agent: AgentDef) =>
  checkAgentConfigSyncImpl(agent, async () => ({ preSkillShellCommand: "supported" }))

/** All canonical events the check actually expects (non-scheduled, non-empty-hooks). */
function expectedCanonicalEvents(): string[] {
  return [
    ...new Set(manifest.filter((g) => !g.scheduled && g.hooks.length > 0).map((g) => g.event)),
  ]
}

/** Build a settings.hooks object with new-style dispatch commands (includes --agent). */
function buildHooks(events: string[], agentId = "claude"): Record<string, unknown> {
  const hooks: Record<string, unknown> = {}
  for (const event of events) {
    const agentEvent = event.charAt(0).toUpperCase() + event.slice(1)
    hooks[agentEvent] = [
      {
        hooks: [
          {
            type: "command",
            command: `command -v swiz >/dev/null 2>&1 || exit 0; swiz dispatch --agent ${agentId} ${event} ${agentEvent}`,
          },
        ],
      },
    ]
  }
  return hooks
}

/** Build a settings.hooks object with old-style dispatch commands (no --agent). */
function buildOldStyleHooks(events: string[]): Record<string, unknown> {
  const hooks: Record<string, unknown> = {}
  for (const event of events) {
    const agentEvent = event.charAt(0).toUpperCase() + event.slice(1)
    hooks[agentEvent] = [
      {
        hooks: [
          {
            type: "command",
            command: `command -v swiz >/dev/null 2>&1 || exit 0; swiz dispatch ${event} ${agentEvent}`,
          },
        ],
      },
    ]
  }
  return hooks
}

function makeAgent(settingsPath: string, overrides: Partial<AgentDef> = {}): AgentDef {
  return {
    id: "claude" as AgentDef["id"],
    name: "Test Agent",
    settingsPath,
    hooksKey: "hooks",
    configStyle: "nested",
    binary: "test-binary",
    toolAliases: {},
    eventMap: {},
    tasksEnabled: true,
    hooksConfigurable: true,
    ...overrides,
  } as AgentDef
}

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "agent-config-sync-test-"))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe("checkAgentConfigSync", () => {
  test.each(["unknown", "unsupported"] as const)(
    "%s Claude capability warns without requesting a doomed reinstall",
    async (preSkillShellCommand) => {
      await withTmpDir(async (dir) => {
        const events = expectedCanonicalEvents().filter((event) => event !== "preSkillShellCommand")
        const settingsPath = join(dir, "settings.json")
        await writeFile(settingsPath, JSON.stringify({ hooks: buildHooks(events) }))
        const result = await checkAgentConfigSyncImpl(makeAgent(settingsPath), async () => ({
          preSkillShellCommand,
          ...(preSkillShellCommand === "unsupported" ? { claudeVersion: "2.1.331" } : {}),
        }))
        expect(result.status).toBe("warn")
        expect(result.detail).toContain("2.1.332+")
        expect(result.detail).not.toContain("missing:")
        expect(result.detail).not.toContain("outdated")
      })
    }
  )

  test("supported Claude capability reports a missing PreSkill route", async () => {
    await withTmpDir(async (dir) => {
      const events = expectedCanonicalEvents().filter((event) => event !== "preSkillShellCommand")
      const settingsPath = join(dir, "settings.json")
      await writeFile(settingsPath, JSON.stringify({ hooks: buildHooks(events) }))
      const result = await checkAgentConfigSync(makeAgent(settingsPath))
      expect(result.status).toBe("warn")
      expect(result.detail).toContain("1 missing: preSkillShellCommand")
    })
  })

  test("returns warn when settings file does not exist", async () => {
    await withTmpDir(async (dir) => {
      const agent = makeAgent(join(dir, "nonexistent.json"))
      const result = await checkAgentConfigSync(agent)
      expect(result.status).toBe("warn")
      expect(result.detail).toContain("not found")
    })
  })

  test("returns fail when settings file contains malformed JSON", async () => {
    await withTmpDir(async (dir) => {
      const settingsPath = join(dir, "settings.json")
      await writeFile(settingsPath, "not json at all")
      const result = await checkAgentConfigSync(makeAgent(settingsPath))
      expect(result.status).toBe("fail")
      expect(result.detail).toContain("malformed JSON")
    })
  })

  test("passes when all expected events are dispatched", async () => {
    await withTmpDir(async (dir) => {
      const events = expectedCanonicalEvents()
      const settingsPath = join(dir, "settings.json")
      await writeFile(settingsPath, JSON.stringify({ hooks: buildHooks(events) }))
      const result = await checkAgentConfigSync(makeAgent(settingsPath))
      expect(result.status).toBe("pass")
    })
  })

  test("empty-hooks manifest entries are not flagged as missing", async () => {
    await withTmpDir(async (dir) => {
      const events = expectedCanonicalEvents()
      // Verify the empty-hooks events are excluded from what the check expects
      expect(events).not.toContain("subagentStart")
      expect(events).not.toContain("subagentStop")
      expect(events).not.toContain("sessionEnd")

      const settingsPath = join(dir, "settings.json")
      await writeFile(settingsPath, JSON.stringify({ hooks: buildHooks(events) }))
      const result = await checkAgentConfigSync(makeAgent(settingsPath))
      expect(result.status).toBe("pass")
      expect(result.detail).not.toContain("subagentStart")
      expect(result.detail).not.toContain("subagentStop")
      expect(result.detail).not.toContain("sessionEnd")
    })
  })

  test("unsupportedEvents are not flagged as missing for the agent", async () => {
    await withTmpDir(async (dir) => {
      const unsupportedEvents = ["preCompact", "notification"]
      const events = expectedCanonicalEvents().filter((e) => !unsupportedEvents.includes(e))
      const settingsPath = join(dir, "settings.json")
      await writeFile(settingsPath, JSON.stringify({ hooks: buildHooks(events) }))
      const result = await checkAgentConfigSync(makeAgent(settingsPath, { unsupportedEvents }))
      expect(result.status).toBe("pass")
      expect(result.detail).not.toContain("preCompact")
      expect(result.detail).not.toContain("notification")
    })
  })

  test("warns listing only missing required events, not unsupportedEvents", async () => {
    await withTmpDir(async (dir) => {
      const unsupportedEvents = ["preCompact"]
      const events = expectedCanonicalEvents()
        .filter((e) => !unsupportedEvents.includes(e))
        .filter((e) => e !== "stop")
      const settingsPath = join(dir, "settings.json")
      await writeFile(settingsPath, JSON.stringify({ hooks: buildHooks(events) }))
      const result = await checkAgentConfigSync(makeAgent(settingsPath, { unsupportedEvents }))
      expect(result.status).toBe("warn")
      expect(result.detail).toContain("stop")
      expect(result.detail).not.toContain("preCompact")
    })
  })

  test("warns when all events present but dispatch commands lack --agent flag", async () => {
    await withTmpDir(async (dir) => {
      const events = expectedCanonicalEvents()
      const settingsPath = join(dir, "settings.json")
      await writeFile(settingsPath, JSON.stringify({ hooks: buildOldStyleHooks(events) }))
      const result = await checkAgentConfigSync(makeAgent(settingsPath))
      expect(result.status).toBe("warn")
      expect(result.detail).toContain("outdated")
      expect(result.detail).toContain("--agent")
      expect(result.detail).toContain("swiz install")
    })
  })

  test("passes when all events have --agent in dispatch commands", async () => {
    await withTmpDir(async (dir) => {
      const events = expectedCanonicalEvents()
      const settingsPath = join(dir, "settings.json")
      await writeFile(settingsPath, JSON.stringify({ hooks: buildHooks(events, "claude") }))
      const result = await checkAgentConfigSync(makeAgent(settingsPath))
      expect(result.status).toBe("pass")
    })
  })

  test("unsupportedEvents are not flagged as outdated", async () => {
    await withTmpDir(async (dir) => {
      const unsupportedEvents = ["preCompact", "notification"]
      const events = expectedCanonicalEvents().filter((e) => !unsupportedEvents.includes(e))
      // All supported events have --agent; unsupported ones use old style (should not matter)
      const settingsPath = join(dir, "settings.json")
      await writeFile(settingsPath, JSON.stringify({ hooks: buildHooks(events) }))
      const result = await checkAgentConfigSync(makeAgent(settingsPath, { unsupportedEvents }))
      expect(result.status).toBe("pass")
      expect(result.detail).not.toContain("preCompact")
      expect(result.detail).not.toContain("notification")
    })
  })
})
