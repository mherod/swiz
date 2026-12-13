import { describe, expect, it } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { useTempDir } from "../src/utils/test-utils.ts"
import { evaluatePretooluseTrunkModeWorktree } from "./pretooluse-trunk-mode-worktree.ts"

const temp = useTempDir("swiz-worktree-policy-")

function makeInput(toolName: string, trunkMode: boolean, cwd: string): unknown {
  return {
    tool_name: toolName,
    cwd,
    _effectiveSettings: { trunkMode },
  }
}

describe("evaluatePretooluseTrunkModeWorktree", () => {
  for (const tool of ["EnterWorktree", "Agent", "Task"]) {
    it(`requires project opt-in for ${tool} worktree creation`, async () => {
      const cwd = await temp.create()
      const child = join(cwd, "child")
      await mkdir(child)
      await mkdir(join(cwd, ".git"))
      const run = () =>
        evaluatePretooluseTrunkModeWorktree({
          tool_name: tool,
          cwd: child,
          tool_input: tool === "EnterWorktree" ? {} : { isolation: "worktree" },
        })
      const blocked = await run()
      expect(blocked).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
      expect(JSON.stringify(blocked)).toContain("git worktree list")
      expect(JSON.stringify(blocked)).not.toContain("git worktree add")
      const path = join(cwd, ".swiz/config.json")
      await Bun.write(path, JSON.stringify({ allowWorktrees: true }))
      expect(await run()).toEqual({})
      await Bun.write(path, JSON.stringify({ allowWorktrees: true, trunkMode: true }))
      expect(await run()).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
      await Bun.write(path, JSON.stringify({ allowWorktrees: "true" }))
      expect(await run()).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
    })
  }

  it("leaves ordinary delegation and exiting an existing worktree alone", async () => {
    for (const tool_name of ["Agent", "Task", "ExitWorktree"]) {
      expect(await evaluatePretooluseTrunkModeWorktree({ tool_name })).toEqual({})
    }
  })

  it("blocks EnterWorktree when trunk mode is enabled", async () => {
    const tempDir = await temp.create()
    await Bun.write(
      join(tempDir, ".swiz/config.json"),
      JSON.stringify({ trunkMode: true, defaultBranch: "trunk", allowWorktrees: true })
    )

    const result = await evaluatePretooluseTrunkModeWorktree(
      makeInput("EnterWorktree", true, tempDir)
    )

    expect(result).toMatchObject({
      suppressOutput: true,
      hookSpecificOutput: {
        permissionDecision: "deny",
      },
    })
    const hookSpecificOutput = (
      result as { hookSpecificOutput?: { permissionDecisionReason?: string } }
    ).hookSpecificOutput
    const reason = hookSpecificOutput?.permissionDecisionReason ?? ""
    expect(reason).toContain("git worktree")
    expect(reason).toContain("git switch trunk")
    expect(reason).toContain("git switch <existing-branch>")
    expect(reason).toContain("git worktree add <path> <existing-branch>")
    expect(reason).toContain("git fetch origin <existing-PR-branch>:<existing-PR-branch>")
    expect(reason).not.toContain("--detach")
    expect(reason).not.toContain("Worktrees remain disabled")
    expect(reason).toContain("git push origin trunk")
    expect(reason).toContain("Preserve unrelated or peer work before switching")
    expect(reason).toContain("Do not create a feature branch or a new PR")
    expect(result).toMatchObject({
      systemMessage: expect.stringContaining(
        "implement, verify, commit and push new work directly on trunk"
      ),
    })
  })

  it("asks for default-branch resolution instead of guessing main", async () => {
    const tempDir = await temp.create()
    await Bun.write(
      join(tempDir, ".swiz/config.json"),
      JSON.stringify({ trunkMode: true, allowWorktrees: true })
    )
    const result = await evaluatePretooluseTrunkModeWorktree(
      makeInput("EnterWorktree", true, tempDir)
    )
    expect(result).toMatchObject({
      systemMessage: expect.stringContaining("directly on the default branch"),
    })
    expect(JSON.stringify(result)).toContain(
      "Resolve <default-branch> from project settings or origin/HEAD first"
    )
    expect(JSON.stringify(result)).not.toContain("git switch main")
  })

  it("denies EnterWorktree by default even when trunk mode is disabled", async () => {
    const tempDir = await temp.create()
    await Bun.write(join(tempDir, ".swiz/config.json"), JSON.stringify({ trunkMode: false }))

    const result = await evaluatePretooluseTrunkModeWorktree(
      makeInput("EnterWorktree", false, tempDir)
    )

    expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } })
  })

  it("allows non-EnterWorktree tools regardless of trunk mode", async () => {
    const tempDir = await temp.create()
    await Bun.write(join(tempDir, ".swiz/config.json"), JSON.stringify({ trunkMode: true }))

    const result = await evaluatePretooluseTrunkModeWorktree(makeInput("Bash", true, tempDir))

    expect(result).toEqual({})
  })
})
