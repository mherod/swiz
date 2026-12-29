import { describe, expect, test } from "bun:test"
import { SANTA_VERSION_POLICY, santaShellAdvice } from "../utils/santa-guidance.ts"
import { processBlockingResults } from "./blockingStrategy.ts"
import { formatDaemonResponse } from "./cli-output.ts"
import { codexToolFeedback, feedbackFits } from "./codex-tool-feedback.ts"
import { parseValidatedAgentDispatchWireJson } from "./dispatch-zod-surfaces.ts"
import type { HookExecution } from "./engine.ts"

const id = "503d4234-f29d-41da-a88e-223bdf441315"
const status = "On branch main tracking origin/main. 7 uncommitted files."
const reference = [
  `${status} Commit the changes before switching context.`,
  "trunkMode: enabled — commits go to main.",
  "pushGate: disabled — approval policy.",
  ...Array.from({ length: 11 }, (_, i) => `setting${i}: enabled — ${"explanation ".repeat(25)}`),
].join("\n")

function context(additionalContext: string) {
  return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext } }
}

function visible(reply: Record<string, any>): string {
  return [
    reply.stopReason,
    reply.reason,
    reply.systemMessage,
    reply.hookSpecificOutput?.additionalContext,
  ]
    .filter(Boolean)
    .join("\n\n")
}

function execution(file: string): HookExecution {
  return {
    file,
    status: "ok",
    stdoutSnippet: "",
    stderrSnippet: "",
    exitCode: 0,
    startTime: 0,
    endTime: 1,
    durationMs: 1,
    configuredTimeoutSec: 2,
  }
}

describe("Codex Desktop hook details", () => {
  test.each([
    ["lefthook run pre-commit", "Santa blocked /private/helper", "Possible Santa denial"],
    ["santactl fileinfo /private/helper", "Rule: None", "decision is unresolved"],
  ])("keeps local Santa recovery in a crowded reply for %s", (command, stderr, reason) => {
    const text = santaShellAdvice({
      tool_name: "Bash",
      tool_input: { command },
      tool_response: { stderr },
    })!
    const warning = "Another session owns app.ts."
    const shown = codexToolFeedback(
      [
        { hook: "other", text: warning },
        { hook: "posttooluse-santa.ts", text },
      ],
      id
    )
    expect(shown).toContain(reason)
    expect(shown).toContain("/fix-santa")
    expect(shown).toContain(SANTA_VERSION_POLICY)
    expect(shown).not.toContain("/private/helper")
    expect(shown).toContain(warning)
    expect(shown).toContain(`swiz hooks --details ${id}`)
    expect(feedbackFits(shown)).toBe(true)
  })

  test("replays two stacked replies from an older daemon without repeating configuration help", async () => {
    const messages = await Promise.all(
      [43, 46].map(async (age) => {
        const text = [
          reference,
          `Last commit was ${age}m ago.`,
          "Session phase: extended (about 1.5–3 hours active).",
          "Another session owns app.ts.",
        ].join("\n\n")
        const result = await formatDaemonResponse(
          { ...context(text), systemMessage: text },
          "postToolUse",
          "PostToolUse",
          "codex"
        )
        expect(result.systemMessage).toBeUndefined()
        expect(visible(result)).toBe(
          `${status} Trunk mode is active.\n\nAnother session owns app.ts.`
        )
        return visible(result)
      })
    )
    expect(feedbackFits(messages.join("\n\n"))).toBe(true)
  })

  test("preserves a report that fits, even when it is over 300 characters", () => {
    const message = Array.from({ length: 12 }, (_, i) => `Task ${i} needs a separate review.`).join(
      "\n"
    )
    expect(codexToolFeedback([{ hook: "report", text: message }], id)).toBe(message)
    expect(
      visible(
        parseValidatedAgentDispatchWireJson(context(message), "postToolUse", "PostToolUse", "codex")
      )
    ).toBe(message)
  })

  test("reserves space for later warnings, keeps the action and makes each report retrievable", () => {
    const text = ["Build failed", "verbose log\n".repeat(1200), "Run bun run build."].join("\n")
    const warning = "Another session owns app.ts."
    const results = [text, warning, warning].map((message, index) => ({
      execution: execution(`report-${index}`),
      parsed: { ...context(message), tool_input: "private" },
    }))
    const executions: HookExecution[] = []
    const output = {}
    processBlockingResults(results, executions, output, "PostToolUse", { dispatchId: id })
    const reply = parseValidatedAgentDispatchWireJson(output, "postToolUse", "PostToolUse", "codex")
    const shown = visible(reply)
    expect(shown).toContain("Build failed")
    expect(shown).toContain("Run bun run build.")
    expect(shown.split(warning)).toHaveLength(2)
    expect(shown).toContain(`swiz hooks --details ${id}`)
    expect(feedbackFits(shown)).toBe(true)
    expect(executions[0]!.stdoutSnippet).not.toContain("private")
    const detail = JSON.parse(executions[0]!.stdoutSnippet).additionalContext
    expect(detail).toContain("verbose log")
    expect(detail).toContain("omitted")
    expect(detail).toContain("Run bun run build.")
    expect(detail.length).toBeLessThanOrEqual(8192)
  })

  test("keeps the block and a distinct warning when native fields overflow together", () => {
    const reason = ["Review the generated files.", ..."x".repeat(19)].join("\n")
    const input = {
      decision: "block",
      reason,
      ...context("Leave the disputed file untouched."),
      systemMessage: "Another session owns app.ts.",
    }
    const result = parseValidatedAgentDispatchWireJson(input, "postToolUse", "PostToolUse", "codex")
    expect(result.decision).toBe("block")
    expect(result.reason).toContain("Review the generated files.")
    expect(visible(result)).toContain("Leave the disputed file untouched.")
    expect(visible(result)).toContain("Another session owns app.ts.")
    expect(feedbackFits(visible(result))).toBe(true)
  })

  test("never suggests a command containing an external request id with shell syntax", () => {
    const result = codexToolFeedback(
      [{ hook: "report", text: "line\n".repeat(100) }],
      "unsafe-id; other"
    )
    expect(result).not.toContain("unsafe-id")
    expect(result).toContain("hook log")
  })

  test("counts words, blank lines, tabs, wide characters and Unicode separators", () => {
    expect(feedbackFits("a\n".repeat(20))).toBe(false)
    expect(feedbackFits("a\u2028".repeat(20))).toBe(false)
    expect(feedbackFits("界".repeat(25), 1)).toBe(false)
    expect(feedbackFits("\t".repeat(7), 1)).toBe(false)
    expect(feedbackFits(Array(3).fill("x".repeat(26)).join(" "), 2)).toBe(false)
  })

  test.each(["stop", "subagentStop"])(
    "%s also counts wraps within a short multi-line reason",
    (event) => {
      const reason = ["Failure", ..."x".repeat(17), "界".repeat(65), "Run bun run check."].join(
        "\n"
      )
      const result = parseValidatedAgentDispatchWireJson(
        { decision: "block", reason },
        event,
        event,
        "codex"
      )
      expect(result.decision).toBe("block")
      expect(feedbackFits(visible(result))).toBe(true)
      expect(result.reason).toContain("Run bun run check.")
    }
  )

  test.each(["stop", "subagentStop"])("%s rechecks a wide summary after rendering", (event) => {
    const words = `${"界".repeat(12)} `.repeat(70)
    for (const reason of [words, `${words}\nRun bun run check.`]) {
      const reply = parseValidatedAgentDispatchWireJson(
        { decision: "block", reason },
        event,
        event,
        "codex"
      )
      expect(reply.decision).toBe("block")
      expect(reply.reason).toContain("界")
      if (reason.includes("Run")) expect(reply.reason).toEndWith("Run bun run check.")
      expect(feedbackFits(visible(reply))).toBe(true)
    }
  })

  test("limits daemon errors without leaking the unabridged report", async () => {
    const result = await formatDaemonResponse(
      { error: `Failed to load the manifest.\n${"detail\n".repeat(200)}` },
      "postToolUse",
      "PostToolUse",
      "codex"
    )
    expect(visible(result)).toContain("Failed to load the manifest.")
    expect(feedbackFits(visible(result))).toBe(true)
    expect(result.error).toBeUndefined()
  })
})
