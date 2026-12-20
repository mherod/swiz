import { describe, expect, mock, test } from "bun:test"
import { join } from "node:path"
import { parsePmsetBattery, readLinuxBattery } from "../src/utils/battery-level.ts"
import { useTempDir } from "../src/utils/test-utils.ts"
import { evaluateLowBattery } from "./pretooluse-low-battery.ts"
import { findDiskHeavyCommand } from "./pretooluse-low-disk-space.ts"

const tmp = useTempDir("swiz-battery-")
const shell = (command: string) => ({ tool_name: "Bash", tool_input: { command } })

describe("system battery", () => {
  test.each([
    [
      "Now drawing from 'AC Power'\n -InternalBattery-0 (id=39125091)\t9%; charging; present: true",
      9,
    ],
    [" -InternalBattery-0 (id=42)\t0%; discharging; (no estimate)", 0],
    [" -InternalBattery-0\t100%; charged; present: true", 100],
    [" -InternalBattery-0 (id=2)\t3%; present: false", null],
    ["Now drawing from 'AC Power'", null],
    [" -UPS-0 (id=2)\t1%; discharging", null],
    [" -InternalBattery-0 (id=9)\t101%; error", null],
    [" -InternalBattery-0 (id=9)\t-2%; error", null],
    ["No battery available", null],
  ] as const)("parses %s", (line, level) => {
    expect(parsePmsetBattery(line)).toBe(level)
  })

  test("Linux ignores peripherals, missing devices and malformed readings", async () => {
    const dir = await tmp.create()
    for (const [device, type, scope] of [
      ["AC", "Mains", "System"],
      ["mouse", "Battery", "Device"],
      ["BAT0", "Battery", "System"],
    ] as const) {
      const path = join(dir, device)
      await Bun.write(join(path, "type"), type)
      await Bun.write(join(path, "scope"), scope)
      await Bun.write(join(path, "capacity"), "1\n")
    }
    const path = join(dir, "BAT0")
    await Bun.write(join(path, "present"), "0\n")
    expect(await readLinuxBattery(dir)).toBeNull()
    await Bun.write(join(path, "present"), "1\n")
    for (const value of ["", "-1", "101", "9%"]) {
      await Bun.write(join(path, "capacity"), value)
      expect(await readLinuxBattery(dir)).toBeNull()
    }
    await Bun.write(join(path, "capacity"), "9\n")
    expect(await readLinuxBattery(dir)).toBe(9)
  })
})

describe("low battery PreToolUse", () => {
  test.each([
    ["bun run build:production", "build"],
    ["bun run lint", "lint"],
    ["pnpm --filter web type-check", "typecheck"],
    ["env CI=true bash -lc 'pnpm dev && npx tsc --noEmit'", "typecheck"],
    ["bun link && bun run build", "build"],
    ["turbo run dev lint", "lint"],
    ["nx run-many --targets=dev,build", "build"],
    ["make link typecheck", "typecheck"],
    ["./gradlew linkDebug assembleRelease", "build"],
    ["bunx @biomejs/biome check .", "lint"],
    ['echo "$(cargo check)"', "typecheck"],
    ["sh <<'EOF'\nbun run dev\nbun run build\nEOF", "build"],
  ])("blocks %s below 10%", async (command, category) => {
    const result = await evaluateLowBattery(shell(command), () => Promise.resolve(9))
    expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
    const reason = JSON.stringify(result)
    expect(reason).toContain(category)
    expect(reason).toContain("9%")
    expect(reason).toContain("10%")
    expect(reason).not.toMatch(/must act on this|do not try to stop/i)
  })

  test("keeps the original first match for disk diagnostics", () => {
    expect(findDiskHeavyCommand("bun link && bun run build")?.category).toBe("link")
    expect(findDiskHeavyCommand("turbo run dev lint")?.category).toBe("dev")
  })

  test("allows exactly 10%, missing or failed probes and rechecks on recovery", async () => {
    const input = shell("bun run typecheck")
    for (const level of [0, 9.9])
      expect(await evaluateLowBattery(input, () => Promise.resolve(level))).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      })
    for (const level of [10, 100, null, -1, Number.NaN])
      expect(await evaluateLowBattery(input, () => Promise.resolve(level))).toEqual({})
    expect(await evaluateLowBattery(input, () => Promise.reject(new Error("unavailable")))).toEqual(
      {}
    )
  })

  test("samples once for a mixed Codex request and handles argv", async () => {
    const reading = mock(() => Promise.resolve(2))
    const code =
      'await tools.exec_command({cmd:"bun dev"}); await tools.exec_command({cmd:"bun run lint"}); await tools.exec_command({cmd:"cargo build"})'
    for (const input of [
      { tool_name: "functions.exec", tool_input: { code } },
      { tool_name: "functions.exec_command", tool_input: { cmd: ["bash", "-lc", "tsc --noEmit"] } },
    ])
      expect(await evaluateLowBattery(input, reading)).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      })
    expect(reading).toHaveBeenCalledTimes(2)
  })

  test("never probes for unrelated commands, literal examples, or edits", async () => {
    const reader = mock(() => Promise.resolve(0))
    for (const input of [
      ...[
        "bun run dev",
        "bun link",
        "bun test",
        "git status",
        "df -h",
        "eslint --version",
        "tsc --help",
        "echo 'bun run lint'",
        "sh scripts/unknown.sh",
      ].map(shell),
      {
        tool_name: "Write",
        tool_input: { command: "bun run typecheck", content: "bun run build" },
      },
    ])
      expect(await evaluateLowBattery(input, reader)).toEqual({})
    expect(reader).not.toHaveBeenCalled()
  })
})
