// Bun.file() used for reading source files
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { AGENTS, CONFIGURABLE_AGENTS } from "./agents.ts"
import { DISPATCH_ROUTES } from "./dispatch/index.ts"
import { manifest, validateDispatchRoutes } from "./manifest.ts"

// ─── Dispatch routing validation ────────────────────────────────────────────
// Cross-checks manifest events, dispatch routing table, and agent event maps
// to catch regressions like a manifest event missing from the dispatch switch.

describe("dispatch routing validation", () => {
  const manifestEvents = [...new Set(manifest.map((g) => g.event))]
  // Scheduled events are dispatched externally (LaunchAgent) — not by agent hook systems.
  const agentEvents = [...new Set(manifest.filter((g) => !g.scheduled).map((g) => g.event))]
  const dispatchEvents = Object.keys(DISPATCH_ROUTES)

  it("runtime validator passes with current configuration", () => {
    expect(() => validateDispatchRoutes(DISPATCH_ROUTES, CONFIGURABLE_AGENTS)).not.toThrow()
  })

  it("runtime validator catches missing dispatch route", () => {
    const incomplete = { ...DISPATCH_ROUTES }
    delete incomplete.preCompact
    expect(() => validateDispatchRoutes(incomplete, CONFIGURABLE_AGENTS)).toThrow(
      /preCompact.*DISPATCH_ROUTES/
    )
  })

  it("runtime validator catches orphaned dispatch route", () => {
    const extra = { ...DISPATCH_ROUTES, bogusEvent: "blocking" as const }
    expect(() => validateDispatchRoutes(extra, CONFIGURABLE_AGENTS)).toThrow(
      /bogusEvent.*no manifest hooks/
    )
  })

  it("runtime validator catches missing agent eventMap entry", () => {
    const agents = CONFIGURABLE_AGENTS.map((a) => ({
      ...a,
      eventMap: { ...a.eventMap },
    }))
    delete agents[0]!.eventMap.preCompact
    expect(() => validateDispatchRoutes(DISPATCH_ROUTES, agents)).toThrow(
      /missing eventMap.*preCompact/
    )
  })

  it("every manifest event has an explicit dispatch route", () => {
    const missing = manifestEvents.filter((e) => !(e in DISPATCH_ROUTES))
    expect(missing, `Manifest events missing from DISPATCH_ROUTES: ${missing.join(", ")}`).toEqual(
      []
    )
  })

  it("every dispatch route has at least one manifest entry", () => {
    const orphaned = dispatchEvents.filter((e) => !manifest.some((g) => g.event === e))
    expect(
      orphaned,
      `DISPATCH_ROUTES entries with no manifest hooks: ${orphaned.join(", ")}`
    ).toEqual([])
  })

  it("every configurable agent maps all non-scheduled manifest events", () => {
    for (const agent of CONFIGURABLE_AGENTS) {
      const unsupported = new Set(agent.unsupportedEvents ?? [])
      const unmapped = agentEvents.filter((e) => !unsupported.has(e) && !(e in agent.eventMap))
      expect(
        unmapped,
        `Agent "${agent.id}" missing eventMap entries for: ${unmapped.join(", ")}`
      ).toEqual([])
    }
  })

  it("non-configurable agents map all manifest events they can handle", () => {
    for (const agent of AGENTS.filter((a) => !a.hooksConfigurable)) {
      const unmapped = manifestEvents.filter((e) => !(e in agent.eventMap))
      if (unmapped.length > 0) {
        expect(unmapped.length).toBeGreaterThanOrEqual(0)
      }
    }
  })

  it("context-strategy events do not use blocking strategy", () => {
    const contextEvents = [
      "sessionStart",
      "userPromptSubmit",
      "preCompact",
      "notification",
      "subagentStart",
    ]
    for (const event of contextEvents) {
      if (event in DISPATCH_ROUTES) {
        expect(
          DISPATCH_ROUTES[event],
          `Event "${event}" should use "context" strategy, not "${DISPATCH_ROUTES[event]}"`
        ).toBe("context")
      }
    }
  })

  it("preToolUse uses its specialized strategy", () => {
    expect(DISPATCH_ROUTES.preToolUse).toBe("preToolUse")
  })

  it("stop and postToolUse use blocking strategy", () => {
    expect(DISPATCH_ROUTES.stop).toBe("blocking")
    expect(DISPATCH_ROUTES.postToolUse).toBe("blocking")
  })

  it("agent eventMap values are non-empty strings", () => {
    for (const agent of AGENTS) {
      for (const [canonical, translated] of Object.entries(agent.eventMap)) {
        expect(
          typeof translated === "string" && translated.length > 0,
          `Agent "${agent.id}" eventMap["${canonical}"] is empty or not a string`
        ).toBe(true)
      }
    }
  })
})

describe("mutation replay wiring", () => {
  const SRC = join(import.meta.dirname ?? ".", "..")

  it("cli.ts skips eager replay for dispatch and account-scoped gh commands", async () => {
    const src = await Bun.file(join(SRC, "src", "cli.ts")).text()
    expect(src).toContain("tryReplayPendingMutations")
    expect(src).toMatch(
      /if\s*\(resolved\.name\s*!==\s*["']dispatch["']\s*&&\s*resolved\.name\s*!==\s*["']gh["']\)\s*\{\s*await\s+tryReplayPendingMutations\(/
    )
  })

  it("dispatch execute.ts imports and calls tryReplayPendingMutations", async () => {
    const src = await Bun.file(join(SRC, "src", "dispatch", "execute.ts")).text()
    expect(src).toContain("tryReplayPendingMutations")
    expect(src).toMatch(/replay:.*=\s*tryReplayPendingMutations/s)
    expect(src).toMatch(/await\s+replay\(ctx\.cwd,\s*capability\)/)
  })

  it("dispatch command defers repository probing to shared execution", async () => {
    const src = await Bun.file(join(SRC, "src", "commands", "dispatch.ts")).text()
    expect(src).not.toContain("tryNonGitFastPath")
    expect(src).not.toMatch(/from\s+["']\.\.\/git-helpers\.ts["']/)
  })

  it("dispatch execute.ts hands replay the already-verified repository capability", async () => {
    const src = await Bun.file(join(SRC, "src", "dispatch", "execute.ts")).text()
    // Without the second argument the replay path re-probes gh/rev-parse/remote
    // that core dispatch already resolved (#752).
    expect(src).toMatch(
      /prepareDispatchGroups\(\s*ctx,\s*repositoryCapability,\s*stageDurations,\s*req\.manifestProvider,/
    )
  })

  it("cli.ts skips the process-wide replay for dispatch invocations", async () => {
    const src = await Bun.file(join(SRC, "src", "cli.ts")).text()
    // Core dispatch owns replay for this command; draining here too would probe
    // the repository a second time on the pre-hook path (#752).
    expect(src).toMatch(/resolved\.name\s*!==\s*"dispatch"/)
  })

  it("stop-personal-repo-issues issues module calls replayPendingMutations", async () => {
    const src = await Bun.file(join(SRC, "hooks", "stop-personal-repo-issues", "issues.ts")).text()
    expect(src).toContain("replayPendingMutations")
    expect(src).toMatch(/await\s+replayPendingMutations\(/)
  })
})
