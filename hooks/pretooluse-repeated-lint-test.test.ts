import { describe, expect, test } from "bun:test"
import { runBashHook } from "../src/utils/test-utils.ts"
import { classifyCommand, detectOverfiltering } from "./pretooluse-repeated-lint-test.ts"

describe("filter recovery (#1056)", () => {
  const hook = "hooks/pretooluse-repeated-lint-test.ts"
  test.each([
    ["bun test --reporter=dots example.test.ts 2>&1", "tail -1"],
    ["bun run lint", "head -n 3"],
    ["bun run typecheck", "tail -9"],
    ["bun run check", "head -5"],
    ["bun run build", "rg error"],
    ['bun test --reporter=dots -t "one|two" example.test.ts', "tail -3"],
  ])("names the full scope and offers accepted alternatives for %s", async (check, filter) => {
    const result = await runBashHook(hook, `${check} | ${filter}`)
    expect(result.decision).toBe("deny")
    expect(result.reason).toContain("Nothing ran.")
    for (const kind of ["test", "lint", "typecheck", "check", "build"]) {
      expect(result.reason).toMatch(new RegExp(`\\b${kind}\\b`))
    }
    expect(result.reason).toContain(`Run without filters: \`${check}\``)
    const alternatives = [...(result.reason ?? "").matchAll(/`(\| (?:tail|head) -\d+)`/g)]
    expect(alternatives.map((m) => m[1]).sort()).toEqual(["| head -10", "| tail -10"])
    for (const command of [check, ...alternatives.map((m) => `${check} ${m[1]}`)]) {
      for (const script of [
        hook,
        "hooks/pretooluse-banned-commands.ts",
        "hooks/pretooluse-bun-test-concurrent.ts",
      ]) {
        const replay = await runBashHook(script, command)
        expect(replay.decision, replay.reason).not.toBe("deny")
      }
    }
  })
})

test("a whole-suite retry also satisfies the Bun worker limit (#1056)", async () => {
  const result = await runBashHook("hooks/pretooluse-repeated-lint-test.ts", "bun test | head -1")
  const retry = result.reason?.match(/Run without filters: `([^`]+)`/)?.[1]
  expect(retry).toBe("bun test --parallel=4")
  expect((await runBashHook("hooks/pretooluse-bun-test-concurrent.ts", retry!)).decision).toBe(
    "allow"
  )
})

test("does not suggest a truncated command substitution (#1056)", () => {
  const message = detectOverfiltering("bun test $(ls src | head -1) | tail -3", "test")
  expect(message).toContain("Nothing ran.")
  expect(message).not.toContain("Run without filters: `bun test $(ls src`")
})

describe("classifyCommand — quoted body content isolation", () => {
  test("does not classify gh issue create --body with embedded test command as test", () => {
    expect(classifyCommand(`gh issue create --body "bun test --reporter=dots"`)).toBeNull()
  })

  test("does not classify gh issue create --body with embedded lint command as lint", () => {
    expect(classifyCommand(`gh issue create --body "run bun run lint to verify"`)).toBeNull()
  })

  test("does not classify gh issue create --body with embedded build command as build", () => {
    expect(classifyCommand(`gh issue create --body "pnpm run build confirms the fix"`)).toBeNull()
  })

  test("does not classify gh issue create --body with single-quoted body as test", () => {
    expect(classifyCommand(`gh issue create --body 'bun test --concurrent'`)).toBeNull()
  })

  test("does not classify gh pr comment with embedded test mention as test", () => {
    expect(
      classifyCommand(`gh pr comment 123 --body "acceptance: run bun test and verify"`)
    ).toBeNull()
  })
})

describe("classifyCommand — real commands still classified correctly", () => {
  test("classifies bun test as test", () => {
    expect(classifyCommand("bun test")).toBe("test")
  })

  test("classifies bun run test as test", () => {
    expect(classifyCommand("bun run test")).toBe("test")
  })

  test("classifies pnpm run lint as lint", () => {
    expect(classifyCommand("pnpm run lint")).toBe("lint")
  })

  test("classifies bun run typecheck as typecheck", () => {
    expect(classifyCommand("bun run typecheck")).toBe("typecheck")
  })

  test("classifies bun run build as build", () => {
    expect(classifyCommand("bun run build")).toBe("build")
  })
})

describe("detectOverfiltering — command substitutions (#1002)", () => {
  test("head inside a substitution that builds the file list is allowed", () => {
    const cmd = `bun test --parallel=2 a.test.ts $(rg -l "x" src --glob '*.test.ts' | head -1 | tr '\\n' ' ')`
    expect(detectOverfiltering(cmd, "test")).toBeNull()
    expect(detectOverfiltering("bun test `ls src/*.test.ts | head -2`", "test")).toBeNull()
  })

  test("a short head on the test output itself is still denied", () => {
    expect(detectOverfiltering("bun test $(ls src/*.test.ts) | head -3", "test")).not.toBeNull()
  })
})

describe("detectOverfiltering — quoted pipe characters do not trigger false positives", () => {
  test("does not fire for gh command body containing pipe characters", () => {
    // classifyCommand would return null for this gh command, so detectOverfiltering
    // would not be reached in practice — but confirm it returns null when called directly
    // with a kind and a command whose pipe is inside a quoted body.
    const cmd = `gh issue create --body "pipe foo | tail -1 strips context" | cat`
    // When called with an actual kind (simulating a scenario where classification
    // somehow returned a kind), the pipe check fires on the real outer pipe, not the
    // body-embedded one.  The outer `| cat` does not match tail/head/grep patterns.
    expect(detectOverfiltering(cmd, "test")).toBeNull()
  })

  test("still fires for a real test command piped through tail with too few lines", () => {
    expect(detectOverfiltering("bun test | tail -3", "test")).not.toBeNull()
  })

  test("still fires for a real lint command piped through head with too few lines", () => {
    expect(detectOverfiltering("pnpm run lint | head -5", "lint")).not.toBeNull()
  })

  test("allows test commands piped through tail with sufficient lines", () => {
    expect(detectOverfiltering("bun test | tail -15", "test")).toBeNull()
  })
})
