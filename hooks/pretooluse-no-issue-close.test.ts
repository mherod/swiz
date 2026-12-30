import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import { runHook as runHookScript, type SimpleHookResult } from "../src/utils/test-utils.ts"

const HOOK_PATH = resolve(process.cwd(), "hooks/pretooluse-no-issue-close.ts")

async function runHook(command: string): Promise<SimpleHookResult> {
  const result = await runHookScript(HOOK_PATH, {
    tool_name: "Bash",
    tool_input: { command },
    session_id: "test",
    cwd: "/tmp",
  })
  return {
    blocked: result.decision === "deny",
    reason: result.reason ?? "",
  }
}

describe("pretooluse-no-issue-close", () => {
  describe("evidenced completion", () => {
    test.each([
      '--reason completed --comment "Delivered by 50a711a and 9c183da; audit passes"',
      "--reason completed -c https://github.com/mherod/skills/pull/215",
      "-c 'Duplicate of https://github.com/mherod/skills/issues/234#issuecomment-123' --reason completed",
      '--reason=completed --comment="See https://github.com/mherod/skills/commit/50a711a"',
      `--reason completed -c ${"A".repeat(40)}`,
      "--repo mherod/skills -c 'Verified in 50a711a.' --reason completed",
    ])("allows a single completed close with %s", async (args) => {
      expect((await runHook(`gh issue close 247 ${args}`)).blocked).toBe(false)
    })

    test.each([
      '--comment "Delivered by 50a711a"',
      '--reason "not planned" -c 50a711a',
      '--reason completed --comment "All done"',
      '--reason completed -c "See https://example.com/org/repo/issues/123"',
      '--reason completed -c "See https://github.com/org/repo/actions/runs/12345678"',
      "--reason completed -c 50a711",
      `--reason completed -c ${"b".repeat(41)}`,
      '--reason completed --comment "$EVIDENCE"',
      '--reason completed --comment "$(cat 50a711a.md)"',
      "--reason completed --comment-file 50a711a.md",
      "--reason completed -c @50a711a.md",
      "--reason completed -c 50a711a > output",
      '--reason completed --comment "Delivered by 9c183da $MORE"',
      "--reason completed -c 'See https://github.com.example.org/o/r/issues/1'",
      "--reason completed -c done # 50a711a",
      "--reason completed -c #https://github.com/org/repo/issues/234",
      "--reason completed -c '$deadbee'",
      "--reason completed -c done --repo owner/50a711a",
      '--reason completed -c 50a711a --reason "not planned"',
      "--reason completed -c 50a711a --comment done",
    ])("denies incomplete or ambiguous evidence with %s", async (args) => {
      expect((await runHook(`gh issue close 247 ${args}`)).blocked).toBe(true)
    })

    const close = "gh issue close 247 --reason completed -c 50a711a"
    test.each([
      `${close} && gh issue close 234 --reason completed -c 9c183da`,
      `gh issue view 247; ${close}`,
      `echo checking\n${close}`,
      `${close} | cat`,
      `command ${close}`,
      `bash -c '${close}'`,
      `swiz ${close}`,
      "sh /s/github-delivery.sh gh --account someone issue close 247",
      `sh /s/github-delivery.sh ${close}`,
      `bash -o pipefail -c '${close}'`,
      "swiz gh --account --help; gh issue close 247",
      "gh -R owner/repo issue close 247",
      "gh issue --repo owner/repo close 247",
      "gh issue close 247 234 --reason completed -c 50a711a",
      "gh issue close --reason completed -c 50a711a",
      "gh issue close 0 --reason completed -c 50a711a",
      "gh issue close 247 --reason completed --comment 50a711a && echo done",
      "swiz issue resolve 247 --body 'Delivered by 50a711a'",
      "swiz issue close 247 --reason completed -c 50a711a",
      'gh api repos/owner/repo/issues/247 -X PATCH -f "state=closed" -f body=50a711a',
      "gh api repos/owner/repo/issues/247 --raw-field=state=closed",
    ])("refuses other closure routes and multiple segments: %s", async (command) => {
      expect((await runHook(command)).blocked).toBe(true)
    })
  })

  describe("blocks issue-closing commands", () => {
    test("gh issue close", async () => {
      const result = await runHook("gh issue close 123")
      expect(result.blocked).toBe(true)
      expect(result.reason).toContain("Fixes #")
      expect(result.reason).toContain(
        'gh issue close <N> --reason completed --comment "Delivered by <sha>: <criterion → evidence>"'
      )
    })

    test("gh issue close with flags", async () => {
      const result = await runHook("gh issue close 123 --reason completed")
      expect(result.blocked).toBe(true)
    })

    test("swiz issue close", async () => {
      const result = await runHook("swiz issue close 42")
      expect(result.blocked).toBe(true)
    })

    test("swiz issue resolve", async () => {
      const result = await runHook('swiz issue resolve 42 --body "done"')
      expect(result.blocked).toBe(true)
    })

    test("gh api with state=closed", async () => {
      const result = await runHook("gh api repos/owner/repo/issues/123 -X PATCH -f state=closed")
      expect(result.blocked).toBe(true)
    })
  })

  describe("allows non-closing commands", () => {
    test.each([
      "echo 'gh issue close 247'",
      "swiz gh --account",
      "sh /s/script.sh -c 'gh issue close 247'",
      'gh issue comment 247 --body "Run gh issue close 247 after review"',
      "gh api repos/owner/repo/issues/247 --jq 'select(.body == \"state=closed\")'",
      "cat <<'EOF'\ngh issue close 247\nEOF",
    ])("ignores closure examples in data: %s", async (command) => {
      expect((await runHook(command)).blocked).toBe(false)
    })

    test("git log", async () => {
      const result = await runHook("git log --oneline")
      expect(result.blocked).toBe(false)
    })

    test("gh issue view", async () => {
      const result = await runHook("gh issue view 123")
      expect(result.blocked).toBe(false)
    })

    test("gh issue list", async () => {
      const result = await runHook("gh issue list --state open")
      expect(result.blocked).toBe(false)
    })

    test("gh issue edit", async () => {
      const result = await runHook("gh issue edit 123 --add-label bug")
      expect(result.blocked).toBe(false)
    })

    test("swiz tasks complete with issue close in evidence", async () => {
      const result = await runHook(
        'swiz tasks complete 17 --evidence "note:deny on swiz issue close"'
      )
      expect(result.blocked).toBe(false)
    })

    test("git commit with Fixes # in message", async () => {
      const result = await runHook('git commit -m "fix(scope): thing\\n\\nFixes #123"')
      expect(result.blocked).toBe(false)
    })
  })

  describe("passthrough for non-shell tools", () => {
    test("non-Bash tool exits cleanly", async () => {
      const result = await runHookScript(HOOK_PATH, {
        tool_name: "Edit",
        tool_input: { command: "gh issue close 1" },
        session_id: "test",
        cwd: "/tmp",
      })
      expect(result.stdout.trim()).toBe("")
    })
  })
})
