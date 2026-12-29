import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { HookGroup } from "../manifest.ts"
import type { SwizHookOutput } from "../SwizHook.ts"
import { useTempDir } from "../utils/test-utils.ts"
import { executeDispatch } from "./execute.ts"
import { replayPreSkillShellCommand } from "./replay.ts"

const temp = useTempDir("swiz-pre-skill-integration-")
const canonicalEvent = "preSkillShellCommand"
const hookEventName = "PreSkillShellCommand"

function payload(cwd: string, command: string, tool_name = "Bash") {
  return {
    _agent: "claude",
    _env: {},
    hook_event_name: hookEventName,
    session_id: crypto.randomUUID(),
    tool_use_id: "injected-command",
    cwd,
    tool_name,
    tool_input: { command },
    command_name: "example-skill",
    command_source: "project",
    invoked_by: "user",
  }
}

function group(run: () => SwizHookOutput, async = false): HookGroup {
  return {
    event: canonicalEvent,
    matcher: "Bash|PowerShell",
    hooks: [{ hook: { name: "pre-skill-replay-fixture", event: canonicalEvent, async, run } }],
  }
}

describe("registered PreSkillShellCommand policy", () => {
  for (const daemonContext of [false, true]) {
    for (const isRepo of [false, true]) {
      test.each([false, true])(
        `blocks with daemon=${daemonContext}, repository=${isRepo}, subagent=%s`,
        async (subagent) => {
          const cwd = await temp.create()
          const input = {
            ...payload(cwd, "rm -rf /tmp/injected-command-fixture"),
            ...(subagent ? { agent_id: "child", agent_type: "Explore" } : {}),
          }
          const result = await executeDispatch({
            canonicalEvent,
            hookEventName,
            payloadStr: JSON.stringify(input),
            daemonContext,
            settingsHomeOverride: await temp.create(),
            repositoryCapabilityProvider: async () => ({
              canonicalRoot: cwd,
              repoKey: "pre-skill-integration",
              isRepo,
              repoSlug: null,
              hasGhCli: false,
              resolvedAt: Date.now(),
            }),
            replayPendingMutations: async () => {},
            disableTranscriptSummaryFallback: true,
          })
          expect(result.timing.hookCount).toBe(1)
          expect(result.response.hookSpecificOutput).toMatchObject({
            hookEventName,
            permissionDecision: "deny",
          })
          expect(result.response.hookSpecificOutput.permissionDecisionReason).toContain(
            "destructive deletion"
          )
        }
      )
    }
  }

  test.each([
    ["Bash", "git status --short"],
    ["PowerShell", "Get-Location"],
  ])(
    "permits ordinary %s context commands without loading prerequisites",
    async (tool, command) => {
      const cwd = await temp.create()
      const result = await executeDispatch({
        canonicalEvent,
        hookEventName,
        payloadStr: JSON.stringify(payload(cwd, command!, tool)),
        settingsHomeOverride: await temp.create(),
        disableTranscriptSummaryFallback: true,
      })
      expect(result.timing.hookCount).toBe(1)
      expect(result.response.hookSpecificOutput).toEqual({ hookEventName })
      expect(result.response.continue).not.toBe(false)
    }
  )
})

describe("PreSkill replay", () => {
  test.each([
    { hookSpecificOutput: { permissionDecision: "ask" } },
    { hookSpecificOutput: { permissionDecision: "allow", updatedInput: { command: "changed" } } },
    { decision: "block", reason: "blocked" },
  ])("reports unsupported permission behavior as a veto: %j", async (output) => {
    const traces = await replayPreSkillShellCommand(
      [group(() => output as SwizHookOutput)],
      JSON.stringify(payload(await temp.create(), "printf ready"))
    )
    expect(traces).toHaveLength(1)
    expect(traces[0]?.status).toBe("deny")
    expect(JSON.parse(traces[0]!.output!).hookSpecificOutput).toMatchObject({
      hookEventName,
      permissionDecision: "deny",
    })
  })

  test("reports a failed check as a denial", async () => {
    const traces = await replayPreSkillShellCommand(
      [
        group(() => {
          throw new Error("fixture failure")
        }),
      ],
      JSON.stringify(payload(await temp.create(), "printf ready"))
    )
    expect(traces[0]?.status).toBe("deny")
    expect(traces[0]?.output).toContain("could not check")
  })

  test("rejects fire-and-forget checks before running any hooks", async () => {
    let ran = false
    const traces = await replayPreSkillShellCommand(
      [
        group(() => {
          ran = true
          return {}
        }, true),
      ],
      JSON.stringify(payload(await temp.create(), "printf ready"))
    )
    expect(ran).toBe(false)
    expect(traces[0]?.status).toBe("deny")
  })

  test("preserves a stop of the whole skill", async () => {
    const traces = await replayPreSkillShellCommand(
      [group(() => ({ continue: false, stopReason: "Stop this skill." }))],
      JSON.stringify(payload(await temp.create(), "printf ready"))
    )
    expect(traces[0]?.status).toBe("block")
    expect(JSON.parse(traces[0]!.output!)).toEqual({
      continue: false,
      stopReason: "Stop this skill.",
    })
  })
})

describe("PreSkill native CLI boundary", () => {
  // PROCESS_CONTRACT_TEST: proves actual thin/full entrypoints use the registered policy.
  for (const full of [false, true]) {
    test.each([false, true])(`full-entry=${full}, blocked=%s`, async (blocked) => {
      const cwd = await temp.create()
      const command = blocked ? "rm -rf /tmp/pre-skill-cli-fixture" : "git status --short"
      const args = ["--agent", "claude", canonicalEvent, hookEventName]
      const entry = join(cwd, "full-entry.ts")
      if (full) {
        await Bun.write(
          entry,
          `import { dispatchCommand } from ${JSON.stringify(join(import.meta.dir, "../commands/dispatch.ts"))}\nawait dispatchCommand.run(process.argv.slice(2))`
        )
      }
      const child = Bun.spawn(
        full
          ? [process.execPath, entry, ...args]
          : [process.execPath, join(import.meta.dir, "../../index.ts"), "dispatch", ...args],
        {
          cwd,
          env: {
            ...process.env,
            HOME: cwd,
            TMPDIR: cwd,
            SWIZ_DIRECT: "1",
            SWIZ_NO_DAEMON: "1",
            SWIZ_CAPTURE_INCOMING: "0",
            AI_TEST_NO_BACKEND: "1",
          },
          stdin: new Blob([JSON.stringify(payload(cwd, command))]),
          stdout: "pipe",
          stderr: "pipe",
        }
      )
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(code, stderr).toBe(0)
      const output = JSON.parse(stdout.trim())
      expect(output.hookSpecificOutput.hookEventName).toBe(hookEventName)
      expect(output.hookSpecificOutput.permissionDecision).toBe(blocked ? "deny" : undefined)
      expect(output.hookExecutions).toBeUndefined()
      if (blocked)
        expect(output.hookSpecificOutput.permissionDecisionReason).toContain("destructive deletion")
    })
  }
})
