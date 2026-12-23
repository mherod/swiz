import { describe, expect, test } from "bun:test"
import { makeTranscript, type SimpleHookResult } from "../src/utils/test-utils.ts"
import { evaluatePretooluseBlockPreexistingDismissals } from "./pretooluse-block-preexisting-dismissals.ts"

// ─── Helpers ────────────────────────────────────────────────────────────────

let callCount = 0

/** A tool call as Claude Code records it: a block with an id inside an assistant message. */
function toolCallEntry(name: string, input: Record<string, string>): string {
  callCount++
  return JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: `toolu_${callCount}`, name, input }] },
  })
}

/**
 * The matching result: a block inside a user message, tied to its call by id. It answers the
 * latest call, or an earlier one when `callsBack` says how many calls to skip.
 */
function toolResultEntry(
  text: string,
  { isError = false, callsBack = 0 }: { isError?: boolean; callsBack?: number } = {}
): string {
  return JSON.stringify({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: `toolu_${callCount - callsBack}`,
          is_error: isError,
          content: [{ type: "text", text }],
        },
      ],
    },
  })
}

function shellCommandEntry(command: string): string {
  return toolCallEntry("Bash", { command })
}

function assistantTextEntry(text: string): string {
  return JSON.stringify({
    type: "assistant",
    message: {
      content: [{ type: "text", text }],
    },
  })
}

function editToolEntry(file: string, oldStr: string, newStr: string): string {
  return toolCallEntry("Edit", { file_path: file, old_string: oldStr, new_string: newStr })
}

function readToolEntry(file: string): string {
  return toolCallEntry("Read", { file_path: file })
}

/** A failed check followed by a dismissal: the gate blocks unless something after this clears it. */
function dismissedLintFailure(): string {
  return makeTranscript(
    shellCommandEntry("bun run lint"),
    toolResultEntry("src/foo.ts:10:5 warning: Unused variable\n✖ 1 problem", { isError: true }),
    assistantTextEntry("This warning is pre-existing.")
  )
}

function systemBoundaryEntry(): string {
  return JSON.stringify({ type: "system", content: "Session resumed after compaction." })
}

async function runHook(opts: {
  toolName?: string
  command?: string
  filePath?: string
  transcriptContent: string
  isGitRepo?: boolean
  payload?: Record<string, string>
}): Promise<SimpleHookResult> {
  const toolName = opts.toolName ?? "Bash"
  const toolInput =
    toolName === "Bash"
      ? { command: opts.command ?? "echo hello" }
      : { file_path: opts.filePath ?? "/tmp/test.ts", old_string: "a", new_string: "b" }

  const output = await evaluatePretooluseBlockPreexistingDismissals(
    {
      tool_name: toolName,
      tool_input: toolInput,
      transcript_path: "/test/transcript.jsonl",
      session_id: "test",
      cwd: "/test/repo",
      ...opts.payload,
    },
    {
      runtime: {
        isGitRepo: () => Promise.resolve(opts.isGitRepo ?? true),
        readTranscriptLines: () => Promise.resolve(opts.transcriptContent.split("\n")),
      },
    }
  )
  const parsed = output as Record<string, any>
  const hso = parsed.hookSpecificOutput as Record<string, any> | undefined
  const decision = hso?.permissionDecision ?? parsed.decision
  return {
    blocked: decision === "deny",
    reason: String(hso?.permissionDecisionReason ?? parsed.reason ?? ""),
  }
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("pretooluse-block-preexisting-dismissals", () => {
  test("does not scan Codex history with a Claude-only transcript parser", async () => {
    let reads = 0
    const output = await evaluatePretooluseBlockPreexistingDismissals(
      {
        _agent: "codex",
        tool_name: "Bash",
        tool_input: { command: "echo hello" },
        transcript_path: "/test/large-codex-transcript.jsonl",
        cwd: "/test/repo",
      },
      {
        runtime: {
          isGitRepo: () => Promise.resolve(true),
          readTranscriptLines: () => {
            reads++
            return Promise.resolve([])
          },
        },
      }
    )
    expect(reads).toBe(0)
    expect((output as any).hookSpecificOutput?.permissionDecisionReason).toContain(
      "diagnostic-ownership"
    )
  })

  describe("passthrough — no diagnostic output", () => {
    test("empty transcript allows tool calls", async () => {
      const result = await runHook({ transcriptContent: "" })
      expect(result.blocked).toBe(false)
    })

    test("transcript without diagnostic output allows tool calls", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("git status"),
        toolResultEntry("On branch main\nnothing to commit"),
        assistantTextEntry("The working tree is clean. These are pre-existing files.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(false)
    })
  })

  describe("passthrough — no dismissal claim", () => {
    test("diagnostic output without dismissal allows tool calls", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 error: Unused variable 'x'\n✖ 1 problem"),
        assistantTextEntry("I see a lint error. Let me fix it.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(false)
    })
  })

  describe("block — dismissal after diagnostic output", () => {
    test("'pre-existing' claim after lint errors blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 warning: Unused variable\n✖ 1 problem"),
        assistantTextEntry("This warning is pre-existing and unrelated to our changes.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
      expect(result.reason).toContain("dismissing diagnostic ownership")
      expect(result.reason).not.toContain("This warning is pre-existing")
    })

    test("'existed before' claim after test failures blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun test --concurrent"),
        toolResultEntry("FAIL src/utils.test.ts\n  ✗ should validate input"),
        assistantTextEntry("This test failure existed before our refactoring.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
      expect(result.reason).toContain("Acceptable next actions")
      expect(result.reason).not.toContain("existed before")
    })

    test("'unrelated to this refactor' claim blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run typecheck"),
        toolResultEntry("src/api.ts(15,3): error TS2322: Type 'string' is not assignable"),
        assistantTextEntry("This type error is unrelated to this refactor.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })

    test("'not introduced by' claim blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/x.ts:5:1 error: Missing return type\n✖ 1 problem"),
        assistantTextEntry("This error was not introduced by our changes.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })

    test("'no new errors' claim blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/x.ts:5:1 warning: Unused import\n✖ 1 problem"),
        assistantTextEntry("There are no new errors from our changes.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })

    test("'already present' claim blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run typecheck"),
        toolResultEntry("error TS2345: Argument of type 'number' is not assignable"),
        assistantTextEntry("This type error was already present before our work.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })

    test("'outside the scope' claim blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/old.ts:100:1 warning: complexity\n✖ 1 problem"),
        assistantTextEntry("This warning is outside the scope of our current changes.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })

    test("block message includes diagnostic snippet", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 warning: Unused variable 'x'\n✖ 1 problem"),
        assistantTextEntry("That warning is pre-existing.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
      expect(result.reason).toContain("warning")
    })

    test("blocks Edit tool calls too, not just Bash", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 error: Missing semicolon\n✖ 1 problem"),
        assistantTextEntry("This error is pre-existing in the codebase.")
      )
      const result = await runHook({
        toolName: "Edit",
        transcriptContent: transcript,
      })
      expect(result.blocked).toBe(true)
    })
  })

  describe("gate clears — fix applied after dismissal", () => {
    test("edit tool call after dismissal clears the gate", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 warning: Unused variable\n✖ 1 problem"),
        assistantTextEntry("This warning is pre-existing."),
        editToolEntry("src/foo.ts", "const x = 1", ""),
        toolResultEntry("Done")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(false)
    })
  })

  describe("gate clears — scoped verification after dismissal", () => {
    test("lint on specific file after dismissal clears the gate", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 warning: Unused variable\n✖ 1 problem"),
        assistantTextEntry("This warning is pre-existing."),
        shellCommandEntry("bun run lint --only src/changed.ts"),
        toolResultEntry("Done")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(false)
    })
  })

  describe("gate clears — baseline evidence after dismissal", () => {
    test("git diff after dismissal clears the gate", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 warning: Unused variable\n✖ 1 problem"),
        assistantTextEntry("This warning is pre-existing."),
        shellCommandEntry("git diff main -- src/foo.ts"),
        toolResultEntry("Done")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(false)
    })

    test("git log after dismissal clears the gate", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 warning: Unused variable\n✖ 1 problem"),
        assistantTextEntry("This warning is pre-existing."),
        shellCommandEntry("git log --oneline -5 src/foo.ts"),
        toolResultEntry("Done")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(false)
    })
  })

  describe("passthrough — diagnostic command itself is not blocked", () => {
    test("running lint after dismissal is not blocked (it is proof)", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 warning: Unused variable\n✖ 1 problem"),
        assistantTextEntry("This warning is pre-existing.")
      )
      const result = await runHook({
        command: "bun run lint",
        transcriptContent: transcript,
      })
      expect(result.blocked).toBe(false)
    })

    test("running test after dismissal is not blocked", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun test --concurrent"),
        toolResultEntry("FAIL src/a.test.ts\n  ✗ broken test"),
        assistantTextEntry("This failure is pre-existing.")
      )
      const result = await runHook({
        command: "bun test --concurrent",
        transcriptContent: transcript,
      })
      expect(result.blocked).toBe(false)
    })

    test("running typecheck after dismissal is not blocked", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run typecheck"),
        toolResultEntry("error TS2345: Argument of type 'number'"),
        assistantTextEntry("This error was already existing.")
      )
      const result = await runHook({
        command: "bun run typecheck",
        transcriptContent: transcript,
      })
      expect(result.blocked).toBe(false)
    })
  })

  describe("false positive avoidance", () => {
    test("'pre-existing' in unrelated assistant text without diagnostics is not blocked", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("git status"),
        toolResultEntry("On branch main\nnothing to commit"),
        assistantTextEntry("The pre-existing documentation covers this topic well.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(false)
    })

    test("new diagnostic output after dismissed one resets the cycle", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 warning: Unused variable\n✖ 1 problem"),
        assistantTextEntry("This is pre-existing."),
        // New clean diagnostic output resets the cycle
        shellCommandEntry("bun run lint"),
        toolResultEntry("All checks passed! No errors.")
      )
      const result = await runHook({ transcriptContent: transcript })
      // No diagnostic issues in the latest output, so no block
      expect(result.blocked).toBe(false)
    })

    test("dismissal followed by new diagnostic errors re-triggers on new dismissal", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/a.ts:1:1 warning: unused\n✖ 1 problem"),
        assistantTextEntry("Pre-existing warning."),
        editToolEntry("src/a.ts", "const x", ""),
        // New run with new errors
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/b.ts:5:1 error: Missing return\n✖ 1 problem"),
        assistantTextEntry("This error is not introduced by our changes.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })

    test("non-git directory is not blocked", async () => {
      const result = await runHook({
        isGitRepo: false,
        transcriptContent: makeTranscript(
          shellCommandEntry("bun run lint"),
          toolResultEntry("error: something failed"),
          assistantTextEntry("This is pre-existing.")
        ),
      })
      expect(result.blocked).toBe(false)
    })
  })

  describe("existing issue variant (no 'pre-' prefix)", () => {
    test("'an existing issue' blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/x.ts:5:1 error: Unused variable\n✖ 1 problem"),
        assistantTextEntry("This is an existing issue in the codebase.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })

    test("'existing bug' blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run typecheck"),
        toolResultEntry("src/api.ts(5,3): error TS2322: Type mismatch"),
        assistantTextEntry("That error is an existing bug unrelated to our PR.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })
  })

  describe("already broken/failing variant", () => {
    test("'already broken' blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun test --concurrent"),
        toolResultEntry("FAIL src/utils.test.ts\n  ✗ should parse input"),
        assistantTextEntry("This test was already broken before I started.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })

    test("'already failing' blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 error: Missing return type\n✖ 1 problem"),
        assistantTextEntry("This check was already failing in main.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })
  })

  describe("first-person authorship denial", () => {
    test("'I didn't cause this' blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/old.ts:20:1 warning: complexity\n✖ 1 problem"),
        assistantTextEntry("I didn't cause this — it was there before my edits.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })

    test("'I didn't introduce this' blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run typecheck"),
        toolResultEntry("error TS2345: Argument of type 'number' is not assignable"),
        assistantTextEntry("I didn't introduce this type error.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })
  })

  describe("nothing-to-do-with variant", () => {
    test("'nothing to do with my changes' blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/legacy.ts:5:1 warning: Unused import\n✖ 1 problem"),
        assistantTextEntry("This warning has nothing to do with my changes.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })

    test("'nothing to do with our work' blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run typecheck"),
        toolResultEntry(
          "src/legacy.ts(10,5): error TS7006: Parameter 'x' implicitly has an 'any' type"
        ),
        assistantTextEntry("This error has nothing to do with our work here.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })
  })

  describe("predates claim variant", () => {
    test("'predates this change' blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/x.ts:5:1 warning: complexity\n✖ 1 problem"),
        assistantTextEntry("This warning predates this change.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })
  })

  describe("not caused by claim variant", () => {
    test("'not caused by our changes' blocks", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run typecheck"),
        toolResultEntry("error TS2322: Type 'string' is not assignable"),
        assistantTextEntry("This type error is not caused by our changes.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })

    test("'not caused by my change' blocks after typecheck output", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run typecheck"),
        toolResultEntry(
          "src/manualPruneTaskQueues.ts(12,1): error TS2305: Module has no exported member"
        ),
        assistantTextEntry(
          "Both typecheck failures are pre-existing infrastructure issues — not caused by my change."
        )
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
      expect(result.reason).toContain("dismissing diagnostic ownership")
      expect(result.reason).not.toContain("not caused by")
    })
  })

  describe("pre-existing infrastructure phrasing", () => {
    test("'pre-existing infrastructure issues' (plural) blocks after tsc", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run typecheck"),
        toolResultEntry("error TS2322: Type 'QueueEnum' is not assignable to type 'string'"),
        assistantTextEntry(
          "These are pre-existing infrastructure issues in untouched modules, not regressions."
        )
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
      expect(result.reason).toContain("dismissing diagnostic ownership")
    })

    test("'pre existing' (spaced) blocks after lint diagnostics", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/legacy.ts:1:1 warning: Unexpected any\n✖ 1 problem"),
        assistantTextEntry("That warning is pre existing on main — we didn't introduce it.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
      expect(result.reason).toContain("dismissing diagnostic ownership")
    })
  })

  describe("non-diagnostic tool results do not clear state", () => {
    test("task completion output between dismissal and blocked tool does not clear", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun test --concurrent"),
        toolResultEntry("5571 pass\n127 fail\nRan 5700 tests across 164 files."),
        assistantTextEntry("The 127 remaining failures are likely pre-existing."),
        // Task completion — non-diagnostic tool result must not clear state
        shellCommandEntry('swiz tasks complete 3 --evidence "note:tests pass"'),
        toolResultEntry(
          "✅ #3: in_progress → completed\n  Ensure tests pass\n  Evidence: note:tests pass"
        )
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
      expect(result.reason).toContain("dismissing diagnostic ownership")
    })

    test("file read output between dismissal and blocked tool does not clear", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 warning: Unused variable\n✖ 1 problem"),
        assistantTextEntry("This warning is pre-existing."),
        // Read tool use + result — non-diagnostic, should not clear
        readToolEntry("src/foo.ts"),
        toolResultEntry("1→#!/usr/bin/env bun\n2→import { run } from './cli.ts'\n3→\n4→await run()")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })
  })

  describe("exempt command — verb-only matching", () => {
    test("swiz tasks complete with 'test' in evidence is NOT exempt", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun test --concurrent"),
        toolResultEntry("5571 pass\n127 fail\nRan 5700 tests across 164 files."),
        assistantTextEntry("These failures are pre-existing.")
      )
      const result = await runHook({
        command: 'swiz tasks complete 3 --evidence "note:tests pass — 127 fail (pre-existing)"',
        transcriptContent: transcript,
      })
      expect(result.blocked).toBe(true)
    })

    test("git commit with 'test' in message is NOT exempt", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 warning: Unused variable\n✖ 1 problem"),
        assistantTextEntry("This warning is pre-existing.")
      )
      const result = await runHook({
        command: 'git commit -m "test: add test for feature"',
        transcriptContent: transcript,
      })
      expect(result.blocked).toBe(true)
    })
  })

  describe("cross-session — dismissal before session boundary", () => {
    test("dismissal in prior session (before system boundary) still blocks", async () => {
      const transcript = makeTranscript(
        // Prior session: diagnostic + dismissal
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 warning: Unused variable\n✖ 1 problem"),
        assistantTextEntry("This warning is pre-existing."),
        // Session boundary (compaction)
        systemBoundaryEntry(),
        // Current session: no clearing action taken
        assistantTextEntry("Let me continue working on the feature.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(true)
      expect(result.reason).toContain("dismissing diagnostic ownership")
    })

    test("dismissal in prior session cleared by fix in current session allows", async () => {
      const transcript = makeTranscript(
        // Prior session: diagnostic + dismissal
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 warning: Unused variable\n✖ 1 problem"),
        assistantTextEntry("This warning is pre-existing."),
        // Session boundary (compaction)
        systemBoundaryEntry(),
        // Current session: fix applied
        editToolEntry("src/foo.ts", "const x = 1", ""),
        toolResultEntry("Done")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(false)
    })

    test("dismissal in prior session cleared by clean lint in current session allows", async () => {
      const transcript = makeTranscript(
        // Prior session: diagnostic + dismissal
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 error: Missing return\n✖ 1 problem"),
        assistantTextEntry("This error is not introduced by our changes."),
        // Session boundary (compaction)
        systemBoundaryEntry(),
        // Current session: clean lint output resets
        shellCommandEntry("bun run lint"),
        toolResultEntry("All checks passed! No errors.")
      )
      const result = await runHook({ transcriptContent: transcript })
      expect(result.blocked).toBe(false)
    })
  })

  describe("only a check's own output counts", () => {
    test("a file that mentions errors is not a failed check", async () => {
      const transcript = makeTranscript(
        readToolEntry("src/errors.ts"),
        toolResultEntry("12: return new Failure('error: request failed')"),
        assistantTextEntry("That handling is pre-existing.")
      )
      expect((await runHook({ transcriptContent: transcript })).blocked).toBe(false)
    })

    test("parallel results are matched to their own calls", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        shellCommandEntry("rg -n error src"),
        toolResultEntry("src/foo.ts:10:5 error: Missing return", { isError: true, callsBack: 1 }),
        toolResultEntry("src/bar.ts:3: nothing to report"),
        assistantTextEntry("This error is pre-existing.")
      )
      expect((await runHook({ transcriptContent: transcript })).blocked).toBe(true)
    })

    test("a checker run by name counts", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bunx tsc --noEmit"),
        toolResultEntry("src/a.ts(1,1): error TS2322: Type mismatch", { isError: true }),
        assistantTextEntry("This error is pre-existing.")
      )
      expect((await runHook({ transcriptContent: transcript })).blocked).toBe(true)
    })

    test.each([
      " 98 pass\n 0 fail\nRan 98 tests across 2 files.",
      "# pass 12\n# fail 0",
      "Checked 40 files. Found 0 errors.",
      "Errors: 0, Warnings: 0",
      "(pass) shows an error when the request fails",
      "$ biome lint --error-on-warnings app lib",
      "/docs/platform/error-pages.html",
      "- Adjust chunk size limit for this warning via build.chunkSizeWarningLimit.",
    ])("a passing check is not a problem: %s", async (output) => {
      const transcript = makeTranscript(
        shellCommandEntry("bun test src/foo.test.ts"),
        toolResultEntry(output),
        assistantTextEntry("The other behaviour is pre-existing.")
      )
      expect((await runHook({ transcriptContent: transcript })).blocked).toBe(false)
    })

    test("a real failure beside a clean count still counts", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun test src/foo.test.ts && bun run lint"),
        toolResultEntry(" 98 pass\n 0 fail\nFound 3 errors.", { isError: true }),
        assistantTextEntry("Those are pre-existing.")
      )
      expect((await runHook({ transcriptContent: transcript })).blocked).toBe(true)
    })
  })

  describe("talking about a dismissal is not making one", () => {
    test.each([
      'The hook blocks calling a problem "pre-existing" without proof.',
      "The `pre-existing` pattern matched.",
    ])("quoted wording is allowed: %s", async (said) => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 error: Missing return", { isError: true }),
        assistantTextEntry(said)
      )
      expect((await runHook({ transcriptContent: transcript })).blocked).toBe(false)
    })
  })

  describe("evidence must have run", () => {
    test("history checked before the claim is evidence", async () => {
      const transcript = makeTranscript(
        shellCommandEntry("bun run lint"),
        toolResultEntry("src/foo.ts:10:5 error: Missing return", { isError: true }),
        shellCommandEntry("git -C /test/repo blame -L 10,10 src/foo.ts"),
        toolResultEntry("a1b2c3d4 (Dev 2025-01-01 10) return"),
        assistantTextEntry("This error is pre-existing: the line dates from January 2025.")
      )
      expect((await runHook({ transcriptContent: transcript })).blocked).toBe(false)
    })

    test("a call that a hook refused is not evidence", async () => {
      const transcript = makeTranscript(
        dismissedLintFailure(),
        shellCommandEntry("git log --oneline -5 src/foo.ts"),
        toolResultEntry("PreToolUse:Bash hook error: Sync tasks first", { isError: true })
      )
      expect((await runHook({ transcriptContent: transcript })).blocked).toBe(true)
    })

    test("a refused edit is not a fix", async () => {
      const transcript = makeTranscript(
        dismissedLintFailure(),
        editToolEntry("src/other.ts", "a", "b"),
        toolResultEntry("PreToolUse:Edit hook error: BLOCKED", { isError: true })
      )
      expect((await runHook({ transcriptContent: transcript })).blocked).toBe(true)
    })

    test("the call being judged is not its own evidence", async () => {
      const transcript = makeTranscript(
        dismissedLintFailure(),
        editToolEntry("/tmp/test.ts", "a", "b")
      )
      const result = await runHook({ toolName: "Edit", transcriptContent: transcript })
      expect(result.blocked).toBe(true)
    })

    test("a check sent to the background has not passed yet", async () => {
      const transcript = makeTranscript(
        dismissedLintFailure(),
        shellCommandEntry("bun run lint"),
        toolResultEntry("Command running in background with ID: b1. Output is being written.")
      )
      expect((await runHook({ transcriptContent: transcript })).blocked).toBe(true)
    })
  })

  describe("every remedy the message offers is possible", () => {
    test("a file named in the output can be edited, and others cannot", async () => {
      const transcriptContent = dismissedLintFailure()
      const edit = (filePath: string) => runHook({ toolName: "Edit", filePath, transcriptContent })
      expect((await edit("/test/repo/src/foo.ts")).blocked).toBe(false)
      expect((await edit("/test/repo/src/other.ts")).blocked).toBe(true)
    })

    test.each([
      "bun run lint src/foo.ts",
      "git log -5 src/foo.ts",
      "git -C /test/repo blame src/foo.ts",
      "git diff main -- src/foo.ts",
    ])("allowed while blocked: %s", async (command) => {
      const transcriptContent = dismissedLintFailure()
      expect((await runHook({ command, transcriptContent })).blocked).toBe(false)
      expect((await runHook({ command: "echo hello", transcriptContent })).blocked).toBe(true)
    })
  })

  test("a subagent is not judged on its parent's transcript", async () => {
    const transcriptContent = dismissedLintFailure()
    const result = await runHook({ transcriptContent, payload: { agent_id: "agent-1" } })
    expect(result.blocked).toBe(false)
    expect((await runHook({ transcriptContent })).blocked).toBe(true)
  })
})
