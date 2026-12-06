import { describe, expect, it } from "bun:test"
import { AntigravityHooksFileSchema } from "agent-hook-schemas/antigravity"
import { getAgent } from "../../agents.ts"
import { mergeConfig } from "./config-helpers.ts"

describe("current hook registrations", () => {
  it("installs populated Codex compaction and permission routes", () => {
    const config = mergeConfig(getAgent("codex")!, {})
    for (const event of ["PreCompact", "PostCompact", "PermissionRequest"]) {
      expect(config[event]).toHaveLength(1)
      expect(JSON.stringify(config[event])).toContain(` ${event}`)
    }
    // Known lifecycle events with no bundled handlers need no empty registration.
    for (const event of [
      "SessionEnd",
      "SubagentStart",
      "SubagentStop",
      "PreModelRequest",
      "PostModelRequest",
      "Interrupt",
    ]) {
      expect(config[event]).toBeUndefined()
    }
  })

  it("installs Cursor's native failure route", () => {
    const config = mergeConfig(getAgent("cursor")!, {})
    expect(config.postToolUseFailure).toHaveLength(1)
    expect(JSON.stringify(config.postToolUseFailure)).toContain(
      "postToolUseFailure postToolUseFailure"
    )
  })

  it("caps native Codex SessionEnd handlers at the runtime's three-second maximum", () => {
    const codex = getAgent("codex")!
    // Exercise the entry builder through a populated route, without adding a
    // synthetic SessionEnd handler to the production manifest.
    const config = mergeConfig(
      { ...codex, eventMap: { ...codex.eventMap, stop: "SessionEnd" } },
      {}
    )
    expect(config.SessionEnd?.[0]).toMatchObject({ hooks: [{ timeout: 3 }] })
  })

  it.each(["claude", "codex"])("preserves %s user failure policy across reinstall", (id) => {
    const agent = getAgent(id)!
    const handler = {
      type: "command",
      command: "check-repository-policy",
      onFailure: "block",
      additionalContextLimit: 6000,
    }
    const user = { matcher: "Bash", hooks: [handler] }
    const once = mergeConfig(agent, { PreToolUse: [user] })
    const twice = mergeConfig(agent, once)
    expect(twice.PreToolUse?.[0]).toEqual(user)
    expect(twice).toEqual(once)
  })
})

describe("mergeConfig — Antigravity flat-lifecycle", () => {
  const antigravity = getAgent("antigravity")!

  it("renders lifecycle events as flat {type,command,timeout} entries", () => {
    const config = mergeConfig(antigravity, {})

    expect(Object.keys(config).sort()).toEqual([
      "PostToolUse",
      "PreInvocation",
      "PreToolUse",
      "SessionStart",
      "Stop",
    ])
    expect(AntigravityHooksFileSchema.safeParse({ swiz: config }).success).toBe(true)

    const stop = config.Stop as Array<Record<string, unknown>>
    expect(stop).toHaveLength(1)
    // Flat shape: no nested {matcher,hooks} wrapper, explicit type, no statusMessage.
    // 8s dispatch budget + 3s context-rewrite reserve.
    expect(stop[0]).toMatchObject({ type: "command", timeout: 11 })
    expect(stop[0]).not.toHaveProperty("hooks")
    expect(stop[0]).not.toHaveProperty("matcher")
    expect(stop[0]).not.toHaveProperty("statusMessage")
    expect(String(stop[0]!.command)).toContain("swiz dispatch --agent antigravity stop Stop")

    const pre = config.PreInvocation as Array<Record<string, unknown>>
    expect(String(pre[0]!.command)).toContain(
      "swiz dispatch --agent antigravity userPromptSubmit PreInvocation"
    )
  })

  it("installs nested matchers for native file tools only", () => {
    const config = mergeConfig(antigravity, {})
    for (const event of ["PreToolUse", "PostToolUse"]) {
      const groups = config[event] as Array<{ matcher: string; hooks: Array<{ command: string }> }>
      expect(groups).toHaveLength(1)
      const matcher = new RegExp(groups[0]!.matcher)
      for (const tool of [
        "edit_file",
        "write_file",
        "replace_file_content",
        "multi_replace_file_content",
        "write_to_file",
      ]) {
        expect(matcher.test(tool)).toBe(true)
        expect(matcher.test(`prefix_${tool}`)).toBe(false)
        expect(matcher.test(`${tool}_suffix`)).toBe(false)
      }
      expect(matcher.test("run_command")).toBe(false)
      expect(groups[0]!.hooks[0]!.command).toContain(` ${event}`)
    }
    expect(config.SessionStart?.[0]).toMatchObject({ type: "command", timeout: 11 })
  })

  it("reinstalls idempotently without losing user handlers in a mixed tool group", () => {
    const managed = mergeConfig(antigravity, {})
    const userHook = { command: "echo user-edit-hook", timeout: 5 }
    const group = managed.PreToolUse![0] as { hooks: unknown[] }
    group.hooks.push(userHook)
    const reinstalled = mergeConfig(antigravity, managed)
    expect(reinstalled.PreToolUse![0]).toMatchObject({ hooks: [userHook] })
    expect(mergeConfig(antigravity, reinstalled)).toEqual(reinstalled)
    expect(AntigravityHooksFileSchema.safeParse({ swiz: reinstalled }).success).toBe(true)
  })

  it("preserves user-defined lifecycle entries while replacing swiz-managed ones", () => {
    const existing = {
      Stop: [
        { type: "command", command: "echo user-hook", timeout: 5 },
        {
          type: "command",
          command:
            "command -v swiz >/dev/null 2>&1 || exit 0; swiz dispatch --agent antigravity stop Stop",
          timeout: 180,
        },
      ],
    }
    const config = mergeConfig(antigravity, existing)
    const stop = config.Stop as Array<Record<string, unknown>>
    const commands = stop.map((e) => String(e.command))
    expect(commands).toContain("echo user-hook")
    // Exactly one swiz-managed Stop dispatch entry (the old one stripped, re-added once).
    expect(commands.filter((c) => c.includes("swiz dispatch")).length).toBe(1)
  })
})
