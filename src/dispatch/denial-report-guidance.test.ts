import { describe, expect, test } from "bun:test"
import { neutralAgentEnv, useTempDir } from "../utils/test-utils.ts"
import { appendDenialReportGuidance } from "./denial-report-guidance.ts"
import { PreToolUseStrategy } from "./preToolUseStrategy.ts"

const tmp = useTempDir("swiz-report-guidance-")
const BUILT_IN = "pretooluse-banned-commands"
const REPORT_COMMAND = "gh issue create --repo mherod/swiz"

function denial(reason: string) {
  return {
    systemMessage: "Preview",
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  }
}

async function dispatch(options: {
  output: Record<string, any>
  hookName?: string
  tool?: string
  agentId?: string
}): Promise<Record<string, any>> {
  const { output, hookName = BUILT_IN, tool = "Bash", agentId = "claude" } = options
  return new PreToolUseStrategy().execute({
    canonicalEvent: "preToolUse",
    hookEventName: "PreToolUse",
    cwd: process.cwd(),
    agentId,
    enrichedPayloadStr: JSON.stringify({
      tool_name: tool,
      tool_input: tool === "Bash" ? { command: "true" } : { file_path: "a.ts" },
    }),
    filteredGroups: [
      {
        event: "preToolUse",
        matcher: tool,
        hooks: [{ hook: { name: hookName, event: "preToolUse", run: () => output } }],
      },
    ],
  })
}

function occurrences(response: Record<string, any>): number {
  return JSON.stringify(response.hookSpecificOutput ?? {}).split(REPORT_COMMAND).length - 1
}

describe("denial report guidance", () => {
  // PROCESS_CONTRACT_TEST: the launching agent filters the manifest at module load.
  test("recognizes bundled task hooks even when launched by Codex", async () => {
    const home = await tmp.create()
    const guidance = import.meta.resolve("./denial-report-guidance.ts")
    const probe = `
      import { isBuiltInHook } from ${JSON.stringify(guidance)}
      const hooks = ["stop-incomplete-tasks", "pretooluse-require-tasks", "acme-house-rule"]
      process.stdout.write(JSON.stringify(hooks.map(isBuiltInHook)))
    `
    const child = Bun.spawnSync([process.execPath, "-e", probe], {
      cwd: home,
      env: neutralAgentEnv({ HOME: home, CODEX_THREAD_ID: "report-test", AI_TEST_NO_BACKEND: "1" }),
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    expect(JSON.parse(child.stdout.toString())).toEqual([true, true, false])
  })

  test("follows the reason of a delivered denial exactly once", async () => {
    const response = await dispatch({ output: denial("Use rg instead.") })
    const reason = response.hookSpecificOutput.permissionDecisionReason
    expect(response.hookSpecificOutput.permissionDecision).toBe("deny")
    expect(reason).toStartWith("Use rg instead.\n\nIf this denial looks wrong")
    expect(occurrences(response)).toBe(1)
  })

  test("names the hook, warns that the repository is public and keeps the denial in force", async () => {
    const response = await dispatch({ output: denial("Use rg instead.") })
    const reason = response.hookSpecificOutput.permissionDecisionReason
    expect(reason).toContain(`\`${BUILT_IN}\``)
    expect(reason).toContain("The repository is public")
    expect(reason).toContain("The denial still applies")
  })

  test("leaves the visible preview alone", async () => {
    const response = await dispatch({ output: denial("Use rg instead.") })
    expect(response.systemMessage).toBe("Preview")
  })

  test("reaches a denial that only carries a top-level reason", async () => {
    const response = await dispatch({ output: { decision: "block", reason: "Blocked." } })
    expect(JSON.stringify(response)).toContain(REPORT_COMMAND)
  })

  test("reaches Codex", async () => {
    const response = await dispatch({ output: denial("Use rg instead."), agentId: "codex" })
    expect(response.hookSpecificOutput.permissionDecision).toBe("deny")
    expect(response.hookSpecificOutput.permissionDecisionReason).toContain(REPORT_COMMAND)
  })

  test("does not alter the hook's own output, which may be a shared object", async () => {
    const output = denial("Use rg instead.")
    await dispatch({ output })
    await dispatch({ output })
    expect(output).toEqual(denial("Use rg instead."))
  })

  test("is left off a plugin or project hook's denial", async () => {
    const response = await dispatch({ output: denial("House rule."), hookName: "acme-house-rule" })
    expect(response.hookSpecificOutput.permissionDecision).toBe("deny")
    expect(response.hookSpecificOutput.permissionDecisionReason).toBe("House rule.")
  })

  test("is left off a denial downgraded to advice", async () => {
    const response = await dispatch({ output: denial("Use rg instead."), tool: "Edit" })
    // The advisory prefix proves that this denial took the downgrade path.
    expect(response.hookSpecificOutput.additionalContext).toContain("allowed to proceed")
    expect(JSON.stringify(response)).not.toContain(REPORT_COMMAND)
  })

  test("ignores a response that allows the call", () => {
    const allowed = { reason: "Fine." }
    appendDenialReportGuidance(allowed, `${BUILT_IN}.ts`)
    expect(allowed).toEqual({ reason: "Fine." })

    const blocked = { decision: "block", reason: "Fine." }
    appendDenialReportGuidance(blocked, `${BUILT_IN}.ts`)
    expect(blocked.reason).toContain(REPORT_COMMAND)
  })
})
