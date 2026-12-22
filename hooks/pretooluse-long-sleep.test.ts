import { describe, expect, test } from "bun:test"
import { runBashHook } from "../src/utils/test-utils.ts"

const HOOK = "hooks/pretooluse-long-sleep.ts"

function runHook(command: string) {
  return runBashHook(HOOK, command)
}

describe("pretooluse-long-sleep", () => {
  describe("blocked (>= 30s)", () => {
    test("sleep 30 is denied", async () => {
      const result = await runHook("sleep 30")
      expect(result.decision).toBe("deny")
      expect(result.reason).toContain("sleep 30")
    })

    test("sleep 60 is denied", async () => {
      const result = await runHook("sleep 60")
      expect(result.decision).toBe("deny")
      expect(result.reason).toContain("sleep 60")
    })

    test("sleep 300 is denied", async () => {
      const result = await runHook("sleep 300")
      expect(result.decision).toBe("deny")
    })

    test("reason includes alternative patterns", async () => {
      const result = await runHook("sleep 30")
      expect(result.reason).toContain("Poll with timeout")
    })

    test("accepts the background wait it recommends", async () => {
      const { reason } = await runHook("sleep 400")
      const suggested = reason?.match(/`(until [^`]+)` as a background command/)?.[1]
      expect(suggested).toBeDefined()
      expect((await runHook(suggested!)).decision).toBe("allow")
    })
  })

  describe("quoted text", () => {
    test.each([
      'rg -n "sleep 400" src',
      "rg -n 'sleep 400' hooks/shim.sh",
      'git log --grep "sleep 60"',
    ])("allows a mention: %s", async (command) => {
      expect((await runHook(command)).decision).toBe("allow")
    })

    test.each([
      "sh -c 'sleep 400'",
      'bash -lc "sleep 400"',
      "eval 'sleep 400'",
      'echo "$(sleep 400)"',
      'echo "done" && sleep 400',
    ])("denies a real wait: %s", async (command) => {
      expect((await runHook(command)).decision).toBe("deny")
    })
  })

  describe("allowed (< 30s)", () => {
    test("sleep 29 is allowed", async () => {
      const result = await runHook("sleep 29")
      expect(result.decision).toBe("allow")
    })

    test("sleep 5 is allowed", async () => {
      const result = await runHook("sleep 5")
      expect(result.decision).toBe("allow")
    })

    test("sleep 0 is allowed", async () => {
      const result = await runHook("sleep 0")
      expect(result.decision).toBe("allow")
    })

    test("sleep 1 is allowed", async () => {
      const result = await runHook("sleep 1")
      expect(result.decision).toBe("allow")
    })
  })

  describe("non-sleep commands", () => {
    test("git status is allowed", async () => {
      const result = await runHook("git status")
      expect(result.decision).toBe("allow")
    })

    test("bun test is allowed", async () => {
      const result = await runHook("bun test")
      expect(result.decision).toBe("allow")
    })

    test("poll loop with short inner sleep is allowed", async () => {
      const result = await runHook(
        "timeout 120 bash -c 'while ! curl -s localhost:3000; do sleep 2; done'"
      )
      expect(result.decision).toBe("allow")
    })
  })
})
