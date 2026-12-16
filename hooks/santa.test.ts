import { describe, expect, test } from "bun:test"
import { keepSideEffectPostToolGroups } from "../src/dispatch/blockingStrategy.ts"
import {
  assertNormalizedDispatchPayload,
  parseValidatedAgentDispatchWireJson,
} from "../src/dispatch/dispatch-zod-surfaces.ts"
import { groupMatches } from "../src/dispatch/engine.ts"
import { getHookContext } from "../src/dispatch/execute.ts"
import { normalizeAgentHookPayload } from "../src/dispatch/payload-normalize.ts"
import { bundledHookManifest, hookIdentifier } from "../src/manifest.ts"
import { hookOutputSchema, type JsonLike, type PostToolHookInput } from "../src/schemas.ts"
import { hasSanta, santaShellAdvice } from "../src/utils/santa-guidance.ts"
import dependency from "./posttooluse-dependency-setup.ts"
import post from "./posttooluse-santa.ts"
import startup from "./sessionstart-santa.ts"
import prompt from "./userpromptsubmit-santa.ts"

function shell(tool_response: JsonLike, command = "run-tool"): PostToolHookInput {
  return { tool_name: "Bash", tool_input: { command }, tool_response }
}

function expectLocalOnly(advice: string | undefined | null) {
  expect(advice).toContain("No approval prompts, outreach, drafts or submissions")
  expect(advice).not.toMatch(
    /Open…|Request Access|Workshop|santa-feedback|security team|for escalation|request the same|user-led approval|leave approval requests|offer a redacted draft/i
  )
}

function expectApprovedVersion(advice: string | undefined | null) {
  expectLocalOnly(advice)
  expect(advice).toContain("already approved")
  expect(advice).toContain("project pins and wrappers")
  expect(advice).toContain("local blocker")
}

describe("Santa guidance", () => {
  test("registers both outcome paths and stays active during skills", () => {
    for (const [event, hook] of [
      ["userPromptSubmit", prompt],
      ["sessionStart", startup],
      ["postToolUse", post],
      ["postToolUseFailure", post],
    ] as const) {
      const groups = bundledHookManifest.filter((g) => g.event === event)
      const active = event === "postToolUse" ? keepSideEffectPostToolGroups(groups) : groups
      const files = active.flatMap((g) => g.hooks.map(hookIdentifier))
      expect(files.filter((name) => name === `${hook.name}.ts`)).toHaveLength(1)
    }
  })

  test("limits ambient advice to Macs with Santa tools", async () => {
    const output = hookOutputSchema.parse(await startup.run({}))
    expect(hasSanta()).toBe(process.platform === "darwin" && Bun.which("santactl") !== null)
    if (!hasSanta()) return expect(output).toEqual({})
    expect(output.hookSpecificOutput?.additionalContext).toContain("Exit 137 alone")
    expectApprovedVersion(output.hookSpecificOutput?.additionalContext)
    expect(output.hookSpecificOutput?.hookEventName).toBe("SessionStart")
  })

  test("routes native startup events without repeating advice at compaction", () => {
    const input = assertNormalizedDispatchPayload("sessionStart", {
      _agent: "codex",
      hook_event_name: "SessionStart",
      source: "startup",
    })
    const group = bundledHookManifest.find((g) =>
      g.hooks.some((h) => hookIdentifier(h) === "sessionstart-santa.ts")
    )!
    const matches = (payload: typeof input) => {
      const { toolName, trigger } = getHookContext("sessionStart", payload)
      return groupMatches(group, toolName, trigger, payload)
    }
    expect(matches(input)).toBe(true)
    expect(matches({ ...input, source: "resume" })).toBe(false)
    expect(matches({ ...input, source: "compact" })).toBe(false)
    expect(matches({ ...input, trigger: "compact" })).toBe(false)
  })

  const reports = [
    "Santa couldn’t verify this app. Filename biome",
    "Can you fix a Santa block?",
    "My app was blocked by Santa",
    "My helper was killed by Santa",
    "Santa is blocking my editor",
    "I got a Santa alert for a helper",
    "/fix-santa tool",
    "$fix-santa tool",
    "Let's use /fix-santa to investigate Lefthook",
    "Can you use $fix-santa?",
    "Run `/fix-santa` on the installed tool.",
    "Please run /fix-santa.",
  ]
  test.each(reports)("routes reports without echoing private details: %s", async (report) => {
    const output = hookOutputSchema.parse(await prompt.run({ prompt: `${report} /private/secret` }))
    const advice = output.hookSpecificOutput?.additionalContext
    expect(output.hookSpecificOutput?.hookEventName).toBe("UserPromptSubmit")
    expect(output.decision).toBeUndefined()
    expect(advice).toContain("/fix-santa")
    expect(advice).toContain("codesign --verify --strict")
    expect(advice).toContain("santactl fileinfo --key Rule")
    expect(advice).toContain("Expected Decision is a prediction")
    expectApprovedVersion(advice)
    expect(advice).toContain("PATH")
    expect(advice).toContain("offline")
    expect(advice).toContain("by hash")
    expect(advice).not.toContain("/private/secret")
  })

  const otherPrompts = [
    "Secret Santa gift ideas",
    "fix biome lint",
    "pnpm install",
    "explain SIGKILL",
    "read /Users/dev/skills/fix-santa/SKILL.md",
    "edit /fix-santa-notes",
    "read /fix-santa.md",
    "https://example.org/fix-santa",
    "",
  ]
  test.each(otherPrompts)("ignores unrelated prompts: %s", async (text) => {
    expect(await prompt.run({ prompt: text })).toEqual({})
  })

  test("keeps each tool's checks distinct without pinning a past workaround", async () => {
    const result = hookOutputSchema.parse(
      await prompt.run({ prompt: "Santa blocked pnpm and Biome" })
    )
    expect(result.systemMessage).toContain("Corepack")
    expect(result.systemMessage).toContain("cached pnpm pin")
    expect(result.systemMessage).toContain("read-only lint")
    expect(result.systemMessage).toContain("project pins and wrappers")
    expect(result.systemMessage).not.toContain("Lefthook")
    expect(result.systemMessage).not.toMatch(/\d+\.\d+\.\d+/)
  })

  test("traces the locked Lefthook helper without assuming a PATH override", async () => {
    const result = hookOutputSchema.parse(
      await prompt.run({ prompt: "Let's use /fix-santa to investigate Lefthook" })
    )
    const advice = result.hookSpecificOutput?.additionalContext
    expectApprovedVersion(advice)
    expect(advice).toContain("Lefthook")
    expect(advice).toContain("locked platform")
    expect(advice).toContain("managed Git hooks")
    expect(advice).not.toMatch(/Corepack|Biome|\d+\.\d+\.\d+/)
    expect(santaShellAdvice(shell({ exit_code: 1 }, "lefthook run pre-commit"), true)).toBeNull()
  })

  const kills: JsonLike[] = [
    { exit_code: 137 },
    { exitCode: "137" },
    { metadata: { exit_code: -9 } },
    { signal: "SIGKILL" },
    { signal: 9 },
    '{"exit_code":137,"output":""}',
    "Process exited with code 137",
    "ELIFECYCLE Command failed with exit code 137.",
    "zsh: killed     pnpm --version",
    "zsh:1: killed     ./helper",
    "./build.sh: line 9: 212 Killed: 9  ./helper",
    "Killed: 9",
    "Error: helper killed by signal 9",
    "error: script was terminated by signal SIGKILL (Forced quit)",
    "signal: killed",
    "SIGKILL",
  ]
  test.each(kills)("treats %j as a clue only on a managed Mac", (result) => {
    const input = shell(result)
    expect(santaShellAdvice(input, false)).toBeNull()
    const advice = santaShellAdvice(input, true)
    expect(advice).toContain("alone does not prove")
    expect(advice).toContain("denial log")
    expect(advice).toContain("SHA-256")
    expect(advice).toContain("Do not retry")
    expect(advice).toContain("Never weaken Santa")
    expectApprovedVersion(advice)
  })

  test("checks actual kills even for commands that normally print examples", () => {
    const input = { ...shell("", "rg pnpm"), exit_code: 137 }
    expect(santaShellAdvice(input, true)).toContain("alone does not prove")
  })

  test("recognizes an explicit denial log even when the outer wrapper exits zero", () => {
    const result = {
      exit_code: 0,
      stderr: "santad: action=EXEC|decision=DENY_BINARY|path=/private/tool",
    }
    const advice = santaShellAdvice(shell(result), false)
    expect(advice).toContain("Possible Santa denial")
    expect(advice).not.toContain("/private/tool")
  })

  const unrelated = [
    shell("no output", "echo 'Santa blocked pnpm'"),
    shell("Santa blocked pnpm", "cat troubleshooting.md"),
    shell("SIGKILL", "rg SIGKILL"),
    shell("permission denied"),
    shell({ exit_code: 0, output: "Killed: 9" }),
    shell({ exit_code: 137, timed_out: true }),
    shell({ exit_code: 137, stderr: "OOMKilled" }),
    shell({ exit_code: 137, stderr: "Command timed out" }),
    shell({ metadata: { text: "Santa blocked my tool" }, exit_code: 1 }),
    shell("Killed 3 stale workers successfully"),
    shell("finish: killed stale workers"),
    shell("handler registered for signal 9"),
    shell("santad: action=EXEC|decision=ALLOW_BINARY"),
    shell("137 tests passed"),
    shell('12 | const fixture = "Santa blocked pnpm"', "bun test"),
    shell("(fail) Santa guidance > My app was blocked by Santa [0.45ms]", "bun test"),
    shell(null),
    { ...shell("Killed: 9"), is_interrupt: true },
    { ...shell("Santa blocked tool"), tool_name: "Read" },
    {},
  ]
  test.each(unrelated)("stays silent on unrelated results and known causes: %j", (input) => {
    expect(santaShellAdvice(input, true)).toBeNull()
  })

  const agentEvents = [
    ["codex", "exec_command", "PostToolUse"],
    ["gemini", "run_shell_command", "AfterTool"],
    ["cursor", "Shell", "postToolUseFailure"],
    ["claude", "Bash", "PostToolUseFailure"],
  ] as const
  test.each(agentEvents)("advises on the first %s failure", async (agent, tool, event) => {
    const failure = event.toLowerCase() === "posttoolusefailure"
    const message = "Santa couldn't verify this app. /private/helper"
    const input = {
      _agent: agent,
      hook_event_name: event,
      tool_name: tool,
      tool_input: agent === "codex" ? { cmd: "check private-argument" } : { command: "check" },
      ...(agent === "cursor" ? { error_message: message } : {}),
      ...(agent === "claude" ? { error: message } : {}),
      ...(!failure ? { tool_response: { stderr: message } } : {}),
    }
    normalizeAgentHookPayload(input)
    const output = hookOutputSchema.parse(await post.run(input))
    expect(output.hookSpecificOutput?.hookEventName).toBe(
      failure ? "PostToolUseFailure" : "PostToolUse"
    )
    const wire = parseValidatedAgentDispatchWireJson(
      output,
      failure ? "postToolUseFailure" : "postToolUse",
      event,
      agent
    )
    const advice =
      agent === "cursor" ? wire.additional_context : wire.hookSpecificOutput?.additionalContext
    expect(advice).toContain("/fix-santa")
    expectApprovedVersion(advice)
    expect(JSON.stringify(wire)).not.toMatch(/private|permissionDecision|updatedInput|"decision"/)
  })

  test("resolves policy before suggesting installs or retries", async () => {
    const input = shell(
      "ERR_PNPM_NO_OFFLINE_META\nSanta blocked a helper",
      "pnpm install --offline"
    )
    expect(hookOutputSchema.parse(await post.run(input)).systemMessage).toContain("/fix-santa")
    expect(await dependency.run(input)).toEqual({})
  })
})

describe("read-only Santa inspection", () => {
  const lookup = "env /usr/local/bin/santactl fileinfo --key Rule /private/helper"
  const unresolved = [
    "None",
    "Rule : No matching rule",
    "Expected Decision: Unknown - cannot evaluate statically",
    "Path: /private/helper\n    Rule: None\n    Expected Decision: Unknown",
  ]
  test.each(unresolved)("keeps %s unresolved even at exit zero", (stdout) => {
    const advice = santaShellAdvice(shell({ exit_code: 0, stdout }, lookup))
    expect(advice).toContain("unresolved")
    expectApprovedVersion(advice)
  })

  test("a bare unknown rule still guides the launcher-specific search without echoing paths", () => {
    const command = "santactl fileinfo --key Rule /private/lefthook-darwin-arm64/bin/lefthook"
    const advice = santaShellAdvice(shell("None", command))
    expectApprovedVersion(advice)
    expect(advice).toContain("locked platform")
    expect(advice).not.toContain("/private/")
  })

  test("distinguishes a daemon communication error from a missing rule", () => {
    const advice = santaShellAdvice(shell("Rule : Could not communicate with daemon", lookup))
    expect(advice).toContain("read-only lookup")
    expectLocalOnly(advice)
    expect(advice).toContain("unexecuted")
  })

  const explicitBlocks = [
    "Rule: Blocked (TeamID)",
    "Expected Decision: Denied by rule",
    "Blocklist",
    "  Rule: Denylisted",
  ]
  test.each(explicitBlocks)(
    "an explicit policy block takes priority over ambiguous results: %s",
    (block) => {
      const advice = santaShellAdvice(shell(`Rule: None\n${block}`, lookup))
      expectLocalOnly(advice)
      expect(advice).toContain("Stop remediation")
      expect(advice).toContain("Do not retry or substitute")
      expect(advice).not.toMatch(/already approved|PATH/)
    }
  )

  test("an explicit block takes priority over a communication failure", () => {
    const advice = santaShellAdvice(shell("Could not communicate with daemon\nBlocked", lookup))
    expect(advice).toContain("Stop remediation")
    expectLocalOnly(advice)
  })

  test("does not treat a successful lookup as a denial or authorization to retry", () => {
    expect(santaShellAdvice(shell("Rule: Allowed (CDHash)", lookup))).toBeNull()
    expect(santaShellAdvice(shell("Unknown option --bogus", lookup))).toBeNull()
    expect(santaShellAdvice(shell("None", "echo 'santactl fileinfo'"))).toBeNull()
    expect(santaShellAdvice(shell("Unknown", "santactl status"))).toBeNull()
  })
})
