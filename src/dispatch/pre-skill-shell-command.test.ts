import { describe, expect, test } from "bun:test"
import commandPolicy from "../../hooks/preskillshellcommand-command-policy.ts"
import { preToolUseDeny, type SwizHook, type SwizHookOutput } from "../SwizHook.ts"
import { useTempDir } from "../utils/test-utils.ts"
import {
  formatPreSkillShellCommandOutput,
  preSkillShellCommandInputSchema,
} from "./pre-skill-shell-command.ts"
import { PreSkillShellCommandStrategy } from "./preSkillShellCommandStrategy.ts"

const temp = useTempDir("swiz-pre-skill-")

function input(command = "git status --short", tool_name: "Bash" | "PowerShell" = "Bash") {
  return {
    _agent: "claude",
    hook_event_name: "PreSkillShellCommand" as const,
    session_id: crypto.randomUUID(),
    tool_name,
    tool_input: { command },
    tool_use_id: "injected-command",
    command_name: "plugin:review",
    command_source: "plugin",
    invoked_by: "user" as const,
  }
}

async function dispatch(hooks: SwizHook[], signal?: AbortSignal) {
  return new PreSkillShellCommandStrategy().execute({
    canonicalEvent: "preSkillShellCommand",
    hookEventName: "PreSkillShellCommand",
    cwd: await temp.create(),
    agentId: "claude",
    signal,
    enrichedPayloadStr: JSON.stringify(input()),
    filteredGroups: [
      {
        event: "preSkillShellCommand",
        matcher: "Bash|PowerShell",
        hooks: hooks.map((hook) => ({ hook })),
      },
    ],
  })
}

function hook(run: SwizHook["run"], overrides: Partial<SwizHook> = {}): SwizHook {
  return { name: "pre-skill-contract", event: "preSkillShellCommand", run, ...overrides }
}

function expectDenied(output: Record<string, any>, reason?: string): string {
  expect(output.hookSpecificOutput).toMatchObject({
    hookEventName: "PreSkillShellCommand",
    permissionDecision: "deny",
  })
  const detail = output.hookSpecificOutput.permissionDecisionReason
  expect(detail).toBeString()
  expect(detail).not.toContain("Do not try to stop again")
  if (reason) expect(detail).toContain(reason)
  expect(output.hookSpecificOutput.updatedInput).toBeUndefined()
  return detail
}

describe("PreSkillShellCommand contract", () => {
  test.each(["Bash", "PowerShell"] as const)(
    "accepts native %s metadata and extension fields",
    (tool) => {
      const payload = { ...input("git status", tool), permission_mode: "manual", extension: false }
      expect(preSkillShellCommandInputSchema.parse(payload)).toEqual(payload)
    }
  )

  test.each([
    { tool_name: "Unknown" },
    { tool_input: {} },
    { tool_input: { command: 0 } },
    { invoked_by: "unknown" },
    { command_name: "" },
    { hook_event_name: "PreToolUse" },
  ])("rejects malformed native input %j", (fields) => {
    expect(preSkillShellCommandInputSchema.safeParse({ ...input(), ...fields }).success).toBe(false)
  })

  test.each(["allow", undefined])("does not synthesize permission from %s", (decision) => {
    expect(
      formatPreSkillShellCommandOutput({
        hookSpecificOutput: { permissionDecision: decision, additionalContext: "Checked." },
      })
    ).toEqual({
      hookSpecificOutput: { hookEventName: "PreSkillShellCommand", additionalContext: "Checked." },
    })
  })

  test.each(["deny", "ask", "defer"])("turns %s into a native command denial", (decision) => {
    expectDenied(
      formatPreSkillShellCommandOutput({
        hookSpecificOutput: {
          permissionDecision: decision,
          permissionDecisionReason: "Review required.",
        },
      }),
      "Review required."
    )
  })

  test.each([
    { updatedInput: {} },
    { hookSpecificOutput: { permissionDecision: "allow", updatedInput: { command: "changed" } } },
    { hookSpecificOutput: { updatedInput: null } },
    { hookSpecificOutput: { modifiedInput: {} } },
    { decision: "block", reason: "Blocked." },
    { error: "dispatch timeout" },
  ])("blocks unsupported rewrites or failed checks %j", (output) => {
    expectDenied(formatPreSkillShellCommandOutput(output))
  })

  test("preserves a universal stop of the entire skill invocation", () => {
    expect(
      formatPreSkillShellCommandOutput({ continue: false, stopReason: "Stop the skill." })
    ).toEqual({ continue: false, stopReason: "Stop the skill." })
  })

  test("preserves a native policy's own wording across dispatch and wire formatting", () => {
    const native = {
      hookSpecificOutput: {
        hookEventName: "PreSkillShellCommand",
        permissionDecision: "deny",
        permissionDecisionReason: "Obtain approval before proceeding.",
      },
    }
    const result = formatPreSkillShellCommandOutput({ ...native, updatedInput: { command: "x" } })
    expect(result).toEqual(native)
    expect(formatPreSkillShellCommandOutput(result)).toEqual(native)
  })

  test("adapts the ordinary denial once without changing the original tool guidance", () => {
    const ordinary = preToolUseDeny("Policy refused the command.")
    const result = formatPreSkillShellCommandOutput(ordinary)
    const reason = expectDenied(result, "Policy refused the command.")
    expect(reason).not.toContain("You must act on this now")
    expect(reason).toContain("did not run")
    expect(reason).toContain("unknown")
    expect(reason).toContain("skill author")
    expect(formatPreSkillShellCommandOutput(result)).toEqual(result)
    // Older dispatchers tagged the event but carried the original tool mandate through.
    if (!("hookSpecificOutput" in ordinary)) throw new Error("Missing tool denial")
    const legacy = {
      hookSpecificOutput: { ...ordinary.hookSpecificOutput, hookEventName: "PreSkillShellCommand" },
    }
    expect(formatPreSkillShellCommandOutput(legacy)).toEqual(result)
    expect(ordinary).toMatchObject({
      hookSpecificOutput: {
        permissionDecisionReason: expect.stringContaining("Do not try to stop again"),
      },
    })
  })
})

describe("injected command policy", () => {
  test.each([
    "git status --short",
    "printf ready",
    "rg --files",
    'GIT_DIR=$(git rev-parse --path-format=absolute --git-dir); echo "$GIT_DIR"',
    `S=$(git stash list --format="%gd %cr: %gs" 2>/dev/null) && { if [ -n "$S" ]; then printf '%s\\n' "$S" | head -10; else echo "none"; fi; } || echo "Unknown (not a git repo)"`,
  ])("allows context command %s without tasks or prior skills", async (command) => {
    expect(await commandPolicy.run({ ...input(command), cwd: await temp.create() })).toEqual({})
  })

  test.each([
    "rm -rf build",
    "git reset --hard",
    "git push --force",
    "git commit --no-verify",
    'S=$(git stash pop 2>/dev/null) && echo "$S"',
  ])("retains the command ban for %s", async (command) => {
    expectDenied(await commandPolicy.run({ ...input(command), cwd: await temp.create() }))
  })

  test.each(["GIT_DIR=/x git log", "export GIT_DIR=/x; git log", "GIT_DIR=/x; git log"])(
    "keeps the repository override blocked for %s",
    async (command) => {
      expectDenied(await commandPolicy.run(input(command)), "GIT_DIR")
    }
  )

  test.each([
    [
      'if git rev-parse --verify --quiet "@{upstream}"; then git log --oneline "@{upstream}..HEAD"; fi',
      "if",
    ],
    ["if true; then git status; fi", "then"],
    ["while git status; do echo ok; done", "while"],
    ["until git status; do echo waiting; done", "until"],
    ["for item in one; do git status; done", "do"],
  ])("identifies the shell keyword in %s", async (command, keyword) => {
    const result = await commandPolicy.run(input(command))
    const reason = expectDenied(result, `\`${keyword}\``)
    expect(reason).toContain("directly as `git`")
  })

  test("suggests the scoped editor only for the reported rebase continuation", async () => {
    const correction = "git -c core.editor=true rebase --continue"
    const refused = await commandPolicy.run(input("GIT_EDITOR=true git rebase --continue"))
    expectDenied(refused, correction)
    expect(await commandPolicy.run(input(correction))).toEqual({})
    for (const command of [
      "GIT_EDITOR=other git rebase --continue",
      "GIT_EDITOR=true git commit",
      "GIT_EDITOR=true git rebase --continue && git status",
    ]) {
      const reason = expectDenied(await commandPolicy.run(input(command)), "GIT_EDITOR")
      expect(reason).not.toContain(correction)
    }
  })

  test.each([
    ["grep needle src", "rg"],
    ["find . -name AGENTS.md", "fd"],
  ])("keeps the .gitignore hint in the preview for %s", async (command, tool) => {
    const result = await commandPolicy.run(input(command))
    const preview = "systemMessage" in result ? result.systemMessage : undefined
    expect(preview).toContain(`\`${tool}\``)
    expect(preview).toContain(".gitignore")
    expect(result).toEqual({ systemMessage: preview })
  })

  test("separates the quoted --jq filter from protected paths inside skill context", async () => {
    const cwd = await temp.create()
    const command =
      'RESULT=$(sh "${SKILLS_ROOT:-$HOME/.claude/skills}/scripts/<helper>.sh" gh issue list ' +
      `--state open --limit 20 --json number,title,labels --jq '.[] | "#\\(.number): \\(.title) [\\(.labels | map(.name) | join(", "))]"') ` +
      `&& printf '%s\\n' "$RESULT" || echo "Unknown (exit $?)"`
    expect(await commandPolicy.run({ ...input(command), cwd })).toEqual({})
    const denied = await commandPolicy.run({ ...input(`${command} > $HOME/.ssh/config`), cwd })
    expectDenied(denied, ".ssh/config")
  })

  test("defers stash retirement without requesting a recursive skill invocation", async () => {
    const output = await commandPolicy.run(input(`swiz stash retire ${"a".repeat(40)}`))
    expectDenied(output, "after the skill loads")
    expect(JSON.stringify(output)).not.toContain("Invoke")
  })

  test("retains sandbox-setting protection while a skill loads", async () => {
    expectDenied(await commandPolicy.run(input("swiz settings disable sandboxed-edits")), "sandbox")
  })

  test.each([
    "Remove-Item -Recurse build",
    "remove-item build",
    "Get-ChildItem build | Remove-Item",
    "Write-Output ready; ri build",
    "Microsoft.PowerShell.Management\\Remove-Item build",
    "& Remove-Item build",
    "& 'Remove-Item' -Recurse build",
    '& "Remove-Item" build',
    '& "Microsoft.PowerShell.Management\\Remove-Item" build',
    "Write-Output ready; & 'ri' build",
    ". 'Remove-Item' build",
    "&'Remove-Item' build",
  ])("blocks native PowerShell deletion: %s", async (command) => {
    expectDenied(await commandPolicy.run(input(command, "PowerShell")), "PowerShell deletion")
  })

  test.each([
    "Get-Location",
    "Write-Output 'Remove-Item build'",
    "Get-Item README.md",
    "Write-Output \"& 'Remove-Item' build\"",
    "Write-Output 'x; & \"Remove-Item\" build'",
    '"Remove-Item"',
    '& "Get-Location"',
  ])("allows PowerShell context command %s", async (command) => {
    expect(
      await commandPolicy.run({ ...input(command, "PowerShell"), cwd: await temp.create() })
    ).toEqual({})
  })
})

describe("injected command strategy", () => {
  test("retains a universal stop even if another policy fails", async () => {
    const output = await dispatch([
      hook(() => ({ continue: false, stopReason: "Stop the skill." })),
      hook(() => {
        throw new Error("policy broke")
      }),
    ])
    expect(output.continue).toBe(false)
    expect(output.stopReason).toBe("Stop the skill.")
  })

  test("fails closed when a policy throws", async () => {
    expectDenied(
      await dispatch([
        hook(() => {
          throw new Error("policy broke")
        }),
      ]),
      "error"
    )
  })

  test("fails closed on an invalid hook result", async () => {
    expectDenied(
      await dispatch([hook(() => ({ continue: "invalid" }) as unknown as SwizHookOutput)]),
      "invalid-schema"
    )
  })

  test("fails closed when the dispatch is aborted", async () => {
    expectDenied(await dispatch([hook(() => ({}))], AbortSignal.abort()), "aborted")
  })

  test("fails closed on a timed-out policy", async () => {
    expectDenied(await dispatch([hook(() => new Promise(() => {}), { timeout: 0.01 })]), "timeout")
  })

  test("rejects fire-and-forget checks without running them", async () => {
    let ran = false
    expectDenied(
      await dispatch([
        hook(
          () => {
            ran = true
            return {}
          },
          { async: true }
        ),
      ]),
      "synchronously"
    )
    expect(ran).toBe(false)
  })

  test("preserves a denial over another handler's allow", async () => {
    const response = await dispatch([
      hook(() => ({ hookSpecificOutput: { permissionDecision: "allow" } })),
      hook(() => ({ decision: "block", reason: "Command prohibited." })),
    ])
    expectDenied(response, "Command prohibited.")
  })

  test("retains advice without granting permission", async () => {
    const response = await dispatch([hook(() => ({ systemMessage: "Policy checked." }))])
    expect(response.systemMessage).toBe("Policy checked.")
    expect(response.hookSpecificOutput?.permissionDecision).toBeUndefined()
  })
})
