import { describe, expect, it } from "bun:test"
import type { HookLogEntry } from "../../../hook-log.ts"
import { filterEntries } from "./logs-view.tsx"

function entry(overrides: Partial<HookLogEntry>): HookLogEntry {
  return {
    ts: "2026-01-01T00:00:00.000Z",
    event: "preToolUse",
    hookEventName: "PreToolUse",
    hook: "hooks/example.ts",
    status: "ok",
    durationMs: 5,
    exitCode: 0,
    ...overrides,
  }
}

describe("log filter", () => {
  const bash = entry({ toolName: "Bash" })
  const skipped = entry({ toolName: "Read", status: "skipped", skipReason: "Cooldown" })
  const entries = [bash, skipped]

  it("ignores case and surrounding spaces", () => {
    expect(filterEntries(entries, " bash ", false)).toEqual([bash])
    expect(filterEntries(entries, "PRETOOLUSE", false)).toEqual(entries)
    expect(filterEntries(entries, "cooldown", false)).toEqual([skipped])
  })

  it("hides skipped entries even when they match", () => {
    expect(filterEntries(entries, "", true)).toEqual([bash])
    expect(filterEntries(entries, "cooldown", true)).toEqual([])
  })
})
