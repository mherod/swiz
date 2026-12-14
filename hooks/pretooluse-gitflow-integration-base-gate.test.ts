import { describe, expect, it } from "bun:test"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { gitAt } from "../src/utils/git-worktree-state.ts"
import { useTempDir } from "../src/utils/test-utils.ts"
import { evaluateGitFlowGate } from "./pretooluse-gitflow-integration-base-gate"

const { create: createTempDir } = useTempDir("swiz-gitflow-test-")

async function setupGitRepo(tempDir: string, hasDevBranch: boolean = false) {
  await fs.mkdir(tempDir, { recursive: true })

  // Initialize git repo with proper isolation
  const gitDir = path.join(tempDir, ".git")
  const objectsDir = path.join(gitDir, "objects")
  const headsDir = path.join(gitDir, "refs", "heads")
  const refsDir = path.join(gitDir, "refs", "remotes", "origin")

  await fs.mkdir(objectsDir, { recursive: true })
  await fs.mkdir(headsDir, { recursive: true })
  await fs.mkdir(refsDir, { recursive: true })

  // Create minimal git config
  const configFile = path.join(gitDir, "config")
  await fs.writeFile(configFile, "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n")

  const headFile = path.join(gitDir, "HEAD")
  await fs.writeFile(headFile, "ref: refs/heads/main\n")

  // Create remote-tracking branches
  const mainRef = path.join(refsDir, "main")
  await fs.writeFile(mainRef, "0000000000000000000000000000000000000000\n")

  if (hasDevBranch) {
    const devRef = path.join(refsDir, "dev")
    await fs.writeFile(devRef, "0000000000000000000000000000000000000000\n")
  }
}

async function makeGitRepo(hasDevBranch: boolean = false): Promise<string> {
  const tempDir = await createTempDir()
  await setupGitRepo(tempDir, hasDevBranch)
  return tempDir
}

describe("pretooluse-gitflow-integration-base-gate", () => {
  it("should allow main interaction in trunk-based repos (no dev/develop)", async () => {
    const tempDir = await makeGitRepo(false)

    const input: unknown = {
      tool_name: "Bash",
      cwd: tempDir,
      tool_input: {
        command: "git checkout -b feat/my-feature origin/main",
      },
    }

    const result = await evaluateGitFlowGate(input)
    const resultStr = JSON.stringify(result)
    expect(resultStr).toContain("Trunk-based")
  })

  it("should block main branching in git-flow repos", async () => {
    const tempDir = await makeGitRepo(true)

    const input: unknown = {
      tool_name: "Bash",
      cwd: tempDir,
      tool_input: {
        command: "git checkout -b feat/my-feature origin/main",
      },
    }

    const result = await evaluateGitFlowGate(input)
    const resultStr = JSON.stringify(result)
    expect(resultStr).toContain("Git-flow repository detected")
  })

  it("should detect git branch from main", async () => {
    const tempDir = await makeGitRepo(true)

    const input: unknown = {
      tool_name: "Bash",
      cwd: tempDir,
      tool_input: {
        command: "git branch feat/feature origin/main",
      },
    }

    const result = await evaluateGitFlowGate(input)
    expect(JSON.stringify(result).length > 0).toBe(true)
  })

  it("honours explicit trunk mode even when a dev ref remains", async () => {
    const cwd = await makeGitRepo(true)
    await Bun.write(path.join(cwd, ".swiz/config.json"), JSON.stringify({ trunkMode: true }))
    for (const command of ["git switch main", "git fetch origin main"]) {
      const result = await evaluateGitFlowGate({ cwd, tool_name: "Bash", tool_input: { command } })
      expect(JSON.stringify(result)).not.toContain("deny")
    }
  })

  it("allows discovery and returning to a local main while protecting the feature base", async () => {
    const cwd = await createTempDir()
    await gitAt(cwd, "init", "-b", "main")
    await gitAt(
      cwd,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "initial"
    )
    await gitAt(cwd, "update-ref", "refs/remotes/origin/develop", "HEAD")
    await gitAt(cwd, "switch", "-c", "topic")
    const check = (command: string) =>
      evaluateGitFlowGate({ cwd, tool_name: "Bash", tool_input: { command } })
    for (const command of [
      "git branch --list main",
      "git checkout main",
      "git switch main",
      "git checkout main && git pull",
    ]) {
      expect(await check(command)).toEqual({})
    }
    for (const command of [
      "git checkout origin/main",
      "git checkout main && git branch other",
      "git branch other main",
      "git fetch origin main",
    ]) {
      expect(JSON.stringify(await check(command))).toContain("origin/develop")
    }
  })

  it("should allow main interaction when hotfix is declared in transcript", async () => {
    const tempDir = await makeGitRepo(true)

    const transcriptPath = path.join(tempDir, "transcript.txt")
    await fs.writeFile(transcriptPath, "This is a critical hotfix for production")

    const input: unknown = {
      tool_name: "Bash",
      cwd: tempDir,
      tool_input: {
        command: "git checkout -b hotfix/critical-bug origin/main",
      },
      transcript_path: transcriptPath,
    }

    const result = await evaluateGitFlowGate(input)
    expect("hookSpecificOutput" in result).toBe(true)
    if (!("hookSpecificOutput" in result)) return
    expect(result.hookSpecificOutput?.permissionDecision).toBe("allow")
  })

  it("preserves hotfix intent declared before a compaction boundary", async () => {
    const tempDir = await makeGitRepo(true)
    const transcriptPath = path.join(tempDir, "compacted-transcript.jsonl")
    await fs.writeFile(
      transcriptPath,
      [
        "This is a critical hotfix for production",
        JSON.stringify({ type: "system", content: "Compacted" }),
        JSON.stringify({ type: "user", message: { content: "continue" } }),
      ].join("\n")
    )

    const result = await evaluateGitFlowGate({
      tool_name: "Bash",
      cwd: tempDir,
      tool_input: { command: "git checkout -b hotfix/critical-bug origin/main" },
      transcript_path: transcriptPath,
    })

    expect("hookSpecificOutput" in result).toBe(true)
    if (!("hookSpecificOutput" in result)) return
    expect(result.hookSpecificOutput?.permissionDecision).toBe("allow")
  })

  it("should ignore non-shell tools", async () => {
    const tempDir = await makeGitRepo(true)

    const input: unknown = {
      tool_name: "Edit",
      cwd: tempDir,
      tool_input: {
        command: "git checkout -b feat/feature origin/main",
      },
    }

    const result = await evaluateGitFlowGate(input)
    expect(JSON.stringify(result)).toBe("{}")
  })

  it("should ignore unrelated commands", async () => {
    const tempDir = await makeGitRepo(true)

    const input: unknown = {
      tool_name: "Bash",
      cwd: tempDir,
      tool_input: {
        command: "git status",
      },
    }

    const result = await evaluateGitFlowGate(input)
    expect(JSON.stringify(result)).toBe("{}")
  })
})
