import { describe, expect, it } from "bun:test"
import { blockStopObj } from "./hook-response.ts"
import { spawnWithTimeout } from "./process-utils.ts"

describe("blockStopObj", () => {
  it("keeps a long first line in systemMessage (not 70-char junk truncation)", () => {
    const long = `${"A".repeat(200)} end`
    const out = blockStopObj(`${long}\nline two`)
    expect(typeof out.systemMessage).toBe("string")
    expect(out.systemMessage).toContain("AAAA")
    expect(out.systemMessage).toContain(" end")
    expect(out.systemMessage?.includes("line two")).toBe(false)
    expect((out.systemMessage ?? "").length).toBeGreaterThan(70)
    expect(out.hookSpecificOutput).toBeUndefined()
  })
})

describe("standalone Stop output", () => {
  it.each([
    ["blockStop", "You must act on this now."],
    ["blockStopHumanRequired", "Resolve this block before stopping."],
    ["blockStopRaw", "last line"],
  ])("counts the footer in %s", async (helper, ending) => {
    const reason = `first line\r${"detail\u2028detail\u2029".repeat(12)}last line`
    const result = await spawnWithTimeout([
      process.execPath,
      "--eval",
      `import { ${helper} } from "${import.meta.dir}/hook-response.ts"; ${helper}(${JSON.stringify(reason)})`,
    ])
    expect(result.exitCode).toBe(0)
    const output = JSON.parse(result.stdout)
    expect(output.decision).toBe("block")
    expect(output.reason.split(/\r\n?|\n|\u2028|\u2029/)).toHaveLength(20)
    expect(output.reason.split("\n").at(-1)).toContain(ending)
    expect(output.systemMessage).toBe("first line")
    if (helper === "blockStopHumanRequired") expect(output.resolution).toBe("human-required")
  })
})
