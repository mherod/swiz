import { describe, expect, test } from "bun:test"
import { AGENTS, getAgent } from "../agents.ts"
import { convertSkillContent } from "./skill-conversion.ts"

function standalone(tool: string): string {
  return `Use ${tool} and \`${tool}\`. ${tool}, ${tool}. (${tool})\nLine ends with ${tool}\n`
}

describe("skill tool names in prose", () => {
  for (const from of AGENTS) {
    for (const to of AGENTS) {
      if (from.id === to.id) continue
      test(`${from.id} to ${to.id} preserves compounds and remaps standalone tools`, () => {
        const read = from.toolAliases.Read ?? "Read"
        const prose = [
          "Read-only packaging checks. Write-ahead Edit-friendly Task-based.",
          "pre-Read pre-Write pre-Edit pre-Task Readiness Read_more",
          "Read-Only Read-after-write Task-tool",
          `${read}-only pre-${read} pre-${read}-only ${from.toolAliases.Edit ?? "Edit"}-friendly`,
          "",
        ].join("\n")
        const source = prose + standalone(read)
        const result = convertSkillContent(source, from, to, AGENTS, null)
        expect(result.content).toBe(prose + standalone(to.toolAliases.Read ?? "Read"))
      })
    }
  }

  test("preserves permission specifiers in inline and block allowed-tools", () => {
    const claude = getAgent("claude")!
    const codex = getAgent("codex")!
    for (const tools of [" Read, Bash(git status:*)", "\n  - Read\n  - Bash(git status:*)"]) {
      const source = `---\nallowed-tools:${tools}\n---\nRead-only checks with Read.\n`
      const expectedTools = tools.replace("Read", "read_file").replace("Bash", "shell_command")
      const expected = `---\nallowed-tools:${expectedTools}\n---\nRead-only checks with read_file.\n`
      const converted = convertSkillContent(source, claude, codex, AGENTS, null)
      expect(converted).toEqual({ content: expected, unmapped: [] })
      expect(convertSkillContent(expected, codex, claude, AGENTS, null).content).toBe(source)
    }
  })
})
