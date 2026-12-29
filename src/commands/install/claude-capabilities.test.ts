import { describe, expect, test } from "bun:test"
import { getAgent } from "../../agents.ts"
import type { SpawnWithTimeoutResult } from "../../utils/process-utils.ts"
import {
  agentInstallCompatibilityWarning,
  resolveAgentInstallCapabilities,
} from "./claude-capabilities.ts"

const claude = getAgent("claude")!
const result = (stdout: string): SpawnWithTimeoutResult => ({
  stdout,
  stderr: "",
  exitCode: 0,
  timedOut: false,
})

describe("Claude installation capabilities", () => {
  test.each([
    ["2.1.331 (Claude Code)", "unsupported"],
    ["2.1.332 (Claude Code)", "supported"],
    ["2.1.332-beta.1 (Claude Code)", "unsupported"],
    ["2.2.0 (Claude Code)", "supported"],
    ["3.0.0", "supported"],
    ["unrecognized version", "unknown"],
    ["", "unknown"],
  ] as const)("version %s is %s", async (stdout, expected) => {
    const capabilities = await resolveAgentInstallCapabilities(claude, async (command, options) => {
      expect(command).toEqual(["claude", "--version"])
      expect(options).toMatchObject({ timeoutMs: 2_000, killProcessGroup: true })
      return result(stdout!)
    })
    expect(capabilities.preSkillShellCommand).toBe(expected)
    expect(agentInstallCompatibilityWarning(capabilities) === undefined).toBe(
      expected === "supported"
    )
  })

  test.each([{ exitCode: 1 }, { timedOut: true }, { aborted: true }])(
    "does not trust failed version output %j",
    async (failure) => {
      const capabilities = await resolveAgentInstallCapabilities(claude, async () => ({
        ...result("2.1.332"),
        ...failure,
      }))
      expect(capabilities).toEqual({ preSkillShellCommand: "unknown" })
    }
  )

  test("missing executable is unknown and explains preservation", async () => {
    const capabilities = await resolveAgentInstallCapabilities(claude, async () => {
      throw new Error("Executable not found")
    })
    expect(capabilities).toEqual({ preSkillShellCommand: "unknown" })
    expect(agentInstallCompatibilityWarning(capabilities)).toContain(
      "existing entries are preserved"
    )
  })

  test("other clients need no Claude version probe", async () => {
    for (const id of ["codex", "cursor", "gemini", "antigravity"]) {
      expect(
        await resolveAgentInstallCapabilities(getAgent(id)!, async () => {
          throw new Error("Unexpected version probe")
        })
      ).toEqual({})
    }
  })
})
