import { describe, expect, test } from "bun:test"
import { CodexPostToolUseStdoutSchema } from "agent-hook-schemas/codex"
import postDependencyHook from "../../hooks/posttooluse-dependency-setup.ts"
import { parseValidatedAgentDispatchWireJson } from "../dispatch/dispatch-zod-surfaces.ts"
import { getHomeDir } from "../home.ts"
import { sanitizeHookOutputForAgent } from "./hook-output-agent-compat.ts"

describe("sanitizeHookOutputForAgent", () => {
  test("dependency recovery reaches the Codex model through the validated wire response", async () => {
    const result = await postDependencyHook.run({
      tool_name: "Bash",
      tool_input: { command: "corepack pnpm@12.10.1 install --offline" },
      tool_response: "ERR_PNPM_NO_OFFLINE_META Failed to resolve pinned package metadata",
    })
    const wire = parseValidatedAgentDispatchWireJson(result, "postToolUse", "PostToolUse", "codex")
    const parsed = CodexPostToolUseStdoutSchema.parse(wire)
    expect(parsed.hookSpecificOutput?.additionalContext).toContain("registry-specific metadata")
    expect(parsed.hookSpecificOutput?.additionalContext).toContain("chosen explicit registry")
    expect(parsed.decision).not.toBe("block")
    expect(sanitizeHookOutputForAgent(wire, "codex")).toEqual(wire)
  })

  test("leaves non-Codex hook output unchanged", () => {
    const output = {
      suppressOutput: true,
      systemMessage: "visible",
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: "nested context",
      },
    }

    expect(sanitizeHookOutputForAgent(output, "claude")).toBe(output)
  })

  test("drops hookSpecificOutput on events Claude rejects, keeping the context", () => {
    const output = sanitizeHookOutputForAgent<Record<string, any>>(
      {
        suppressOutput: true,
        hookSpecificOutput: {
          hookEventName: "PostCompact",
          additionalContext: "Post-compaction recovery: run TaskList to re-sync the task queue.",
        },
      },
      "claude"
    )

    expect(output.hookSpecificOutput).toBeUndefined()
    expect(output.systemMessage).toBe(
      "Post-compaction recovery: run TaskList to re-sync the task queue."
    )
  })

  test("keeps an existing systemMessage when dropping a rejected hookSpecificOutput", () => {
    const output = sanitizeHookOutputForAgent<Record<string, any>>(
      {
        systemMessage: "already set",
        hookSpecificOutput: { hookEventName: "PreCompact", additionalContext: "nested" },
      },
      "claude"
    )

    expect(output.hookSpecificOutput).toBeUndefined()
    expect(output.systemMessage).toBe("already set")
  })

  test("leaves SessionStart hookSpecificOutput intact — Claude delivers its context", () => {
    const output = {
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "session context" },
    }

    expect(sanitizeHookOutputForAgent(output, "claude")).toBe(output)
  })

  test("preserves model-visible additionalContext for Codex", () => {
    const output = sanitizeHookOutputForAgent<Record<string, unknown>>(
      {
        suppressOutput: true,
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: "session guidance",
        },
      },
      "codex"
    )

    expect(output).toEqual({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "session guidance" },
    })
  })

  test("preserves multiline Codex context separately from UI warnings", () => {
    const output = sanitizeHookOutputForAgent<Record<string, unknown>>(
      {
        systemMessage: "top\nlevel",
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext: "first line\nsecond line",
        },
      },
      "codex"
    )

    expect(output).toEqual({
      systemMessage: "top\nlevel",
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: "first line\nsecond line",
      },
    })
  })

  test("does not change Codex context punctuation", () => {
    const output = sanitizeHookOutputForAgent<Record<string, unknown>>(
      {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext: "already done.\nwhat next?\nkeep going!",
        },
      },
      "codex"
    )

    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: "already done.\nwhat next?\nkeep going!",
      },
    })
  })

  test("delivers PreToolUse advice without granting permission", () => {
    const output = sanitizeHookOutputForAgent<Record<string, unknown>>(
      {
        suppressOutput: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason: "hint for codex",
        },
      },
      "codex"
    )

    expect(output).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "hint for codex" },
    })
  })

  // #963: advisory dispatch output states no decision; each agent must still see exactly what it
  // saw when that output was an allow.
  const advisory = {
    systemMessage: "Tasks: 1 in_progress.",
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecisionReason: "Continue in ditto-preferred copy mode.",
      additionalContext: "Tasks: 1 in_progress.",
    },
  }

  test("delivers advisory notices to Codex as model context", () => {
    expect(sanitizeHookOutputForAgent<Record<string, unknown>>(advisory, "codex")).toEqual({
      systemMessage: "Tasks: 1 in_progress.",
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: "Tasks: 1 in_progress.\n\nContinue in ditto-preferred copy mode.",
      },
    })
  })

  test("drops an advisory notice for Claude, which shows a reason only on a deny", () => {
    expect(sanitizeHookOutputForAgent<Record<string, unknown>>(advisory, "claude")).toEqual({
      systemMessage: "Tasks: 1 in_progress.",
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: "Tasks: 1 in_progress.",
      },
    })
  })

  test.each(["cursor", "gemini", "antigravity"])(
    "preserves advisory notices for the %s wire adapter",
    (agentId) => {
      const notice = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecisionReason: "Review the result.",
        },
      }
      expect(sanitizeHookOutputForAgent(notice, agentId)).toEqual(notice)
    }
  )

  test("drops a notice-only advisory envelope for Claude entirely", () => {
    const noticeOnly = {
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecisionReason: "A hint." },
    }
    expect(sanitizeHookOutputForAgent<Record<string, unknown>>(noticeOnly, "claude")).toEqual({})
  })

  test("keeps a deny reason for Claude", () => {
    const deny = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "Create a task first.",
      },
    }
    expect(sanitizeHookOutputForAgent(deny, "claude")).toBe(deny)
  })

  test("mirrors PreToolUse deny reason into Codex top-level block fields", () => {
    const output = sanitizeHookOutputForAgent<Record<string, unknown>>(
      {
        suppressOutput: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "blocked for testing",
        },
      },
      "codex"
    )

    expect(output).toEqual({
      decision: "block",
      reason: "blocked for testing",
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "blocked for testing",
      },
    })
  })

  test("keeps context model-visible even when the UI warning repeats it", () => {
    const output = sanitizeHookOutputForAgent<Record<string, unknown>>(
      {
        systemMessage: "git push succeeded.",
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext: "git push succeeded.",
        },
      },
      "codex"
    )

    expect(output).toEqual({
      systemMessage: "git push succeeded.",
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: "git push succeeded.",
      },
    })
  })
})

describe("sanitizeHookOutputForAgent tool-name translation", () => {
  test("leaves canonical tool names untranslated for Claude (identity)", () => {
    const output = {
      reason: "Run TaskList then use Bash to commit.",
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: "Create tasks with TaskCreate before Edit.",
      },
    }
    expect(sanitizeHookOutputForAgent(output, "claude")).toBe(output)
  })

  test("translates canonical tool names to Cursor names in reason", () => {
    const output = sanitizeHookOutputForAgent<Record<string, any>>(
      { reason: "Use Bash to run the command, then Edit the file." },
      "cursor"
    )
    expect(output.reason).toBe("Use Shell to run the command, then StrReplace the file.")
  })

  test("translates and collapses duplicate task aliases for Cursor", () => {
    const output = sanitizeHookOutputForAgent<Record<string, any>>(
      {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: "Use TaskCreate or TaskUpdate to track work.",
        },
      },
      "cursor"
    )
    expect(output.hookSpecificOutput.additionalContext).toBe("Use TodoWrite to track work.")
  })

  test("translates tool names to Gemini names", () => {
    const output = sanitizeHookOutputForAgent<Record<string, any>>(
      { systemMessage: "Bash then Read the file." },
      "gemini"
    )
    expect(output.systemMessage).toBe("run_shell_command then read_file the file.")
  })

  test("translates canonical names for Codex after envelope reshaping", () => {
    const output = sanitizeHookOutputForAgent<Record<string, any>>(
      {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext: "Use Edit to apply the change, then Bash to verify.",
        },
      },
      "codex"
    )
    expect(output.hookSpecificOutput.additionalContext).toBe(
      "Use apply_patch to apply the change, then shell_command to verify."
    )
  })

  test("returns original reference when no tool names present", () => {
    const output = { reason: "All checks passed; nothing to do." }
    expect(sanitizeHookOutputForAgent(output, "cursor")).toBe(output)
  })

  test("does not collapse ordinary repeated prose words", () => {
    const output = sanitizeHookOutputForAgent<Record<string, any>>(
      { reason: "Try again and again until Bash succeeds." },
      "cursor"
    )
    expect(output.reason).toBe("Try again and again until Shell succeeds.")
  })

  test("leaves untranslatable task tools (Codex TaskList) as-is", () => {
    const output = sanitizeHookOutputForAgent<Record<string, any>>(
      { systemMessage: "Run TaskList to check state." },
      "codex"
    )
    expect(output.systemMessage).toBe("Run TaskList to check state.")
  })
})

describe("sanitizeHookOutputForAgent home-path redaction", () => {
  const home = getHomeDir()
  const hasRealHome = home !== "~" && home !== "/"

  test("redacts the home path in reason and nested additionalContext for Claude", () => {
    if (!hasRealHome) return
    const output = sanitizeHookOutputForAgent<Record<string, any>>(
      {
        reason: `Edit ${home}/Development/swiz/src/home.ts`,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: `Memory lives in ${home}/.claude`,
        },
      },
      "claude"
    )
    expect(output.reason).toBe("Edit ~/Development/swiz/src/home.ts")
    expect(output.hookSpecificOutput.additionalContext).toBe("Memory lives in ~/.claude")
  })

  test("redacts the home path in systemMessage and stopReason", () => {
    if (!hasRealHome) return
    const output = sanitizeHookOutputForAgent<Record<string, any>>(
      {
        systemMessage: `cwd ${home}`,
        stopReason: `unpushed work in ${home}/repo`,
      },
      "claude"
    )
    expect(output.systemMessage).toBe("cwd ~")
    expect(output.stopReason).toBe("unpushed work in ~/repo")
  })

  test("preserves identity when no home path is present", () => {
    const output = { reason: "All checks passed; nothing to do." }
    expect(sanitizeHookOutputForAgent(output, "claude")).toBe(output)
  })
})
