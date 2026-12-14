import { describe, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { hookOutputSchema } from "../src/schemas.ts"
import { renderStopAction } from "../src/stop-actions.ts"
import { gitAt } from "../src/utils/git-worktree-state.ts"
import * as ownership from "../src/utils/session-file-ownership.ts"
import { quotePosixShellArg } from "../src/utils/shell-patterns.ts"
import { commitFile, skillLine, useTempDir } from "../src/utils/test-utils.ts"
import { evaluateFileTruncationGuard } from "./posttooluse-file-truncation-guard.ts"
import { evaluatePretooluseBannedCommands as commandGuard } from "./pretooluse-banned-commands.ts"
import { evaluatePretoolusBranchIntentGate as branchIntent } from "./pretooluse-branch-intent-gate.ts"
import { evaluatePretooluseDirtyWorktreeGate } from "./pretooluse-dirty-worktree-gate.ts"
import { evaluateGitFlowGate } from "./pretooluse-gitflow-integration-base-gate.ts"
import { evaluatePretooluseRequireTasks } from "./pretooluse-require-tasks.ts"
import { evaluatePretooluseTrunkModeBranchGate as trunkGate } from "./pretooluse-trunk-mode-branch-gate.ts"
import { getGitMergeState } from "./stop-branch-conflicts/local-merge-validator.ts"
import { collectGitWorkflowStop } from "./stop-git-status/evaluate.ts"
import { evaluateStopNonDefaultBranch } from "./stop-non-default-branch.ts"
import { qualityResultsResponse } from "./stop-quality-checks.ts"

const tmp = useTempDir("swiz-git-advice-")

async function fixture(settings: Record<string, unknown> = {}) {
  const root = await tmp.create()
  const cwd = join(root, "work")
  await gitAt(root, "init", "-b", "main", cwd)
  await gitAt(cwd, "config", "user.name", "Test")
  await gitAt(cwd, "config", "user.email", "test@example.com")
  await gitAt(cwd, "config", "commit.gpgsign", "false")
  await commitFile(cwd, "CLAUDE.md", "Test project")
  await commitFile(cwd, ".gitignore", ".swiz/\n")
  await Bun.write(
    join(cwd, ".swiz/config.json"),
    JSON.stringify({ defaultBranch: "main", ...settings })
  )
  const transcript = join(root, "session.jsonl")
  await Bun.write(transcript, skillLine("work-on-issue"))
  const session = {
    cwd,
    session_id: crypto.randomUUID(),
    _agent: "claude",
    _taskHome: root,
    transcript_path: transcript,
  }
  const shell = (command: string) => ({ ...session, tool_name: "Bash", tool_input: { command } })
  return { cwd, session, shell }
}

function denial(output: unknown): string {
  const hso = hookOutputSchema.parse(output).hookSpecificOutput
  expect(hso?.permissionDecision).toBe("deny")
  return hso?.permissionDecisionReason ?? ""
}

async function checkInspection(input: {
  cwd: string
  tool_name: string
  tool_input: { command: string }
}) {
  expect(await evaluatePretooluseRequireTasks(input)).toEqual({})
  expect(await branchIntent(input)).toEqual({})
  expect(JSON.stringify(await commandGuard(input))).not.toContain('"permissionDecision":"deny"')
}

describe("Git recovery instructions reach the next hook", () => {
  test("truncation produces usable read-only comparisons even with a quoted path", async () => {
    const { cwd, session, shell } = await fixture()
    const name = "agent's notes.txt"
    const file = join(cwd, name)
    await commitFile(cwd, name, "line\n".repeat(200))
    await Bun.write(file, "staged work\n")
    await gitAt(cwd, "add", "--", name)
    await Bun.write(file, "uncommitted work\n")
    const output = await evaluateFileTruncationGuard({
      ...session,
      tool_name: "Edit",
      tool_input: { file_path: file },
    })
    const advice = hookOutputSchema.parse(output).hookSpecificOutput?.additionalContext ?? ""
    const commands = Array.from(advice.matchAll(/`(git [^`]+)`/g), (match) => match[1]!)
    expect(commands).toEqual([
      `git diff HEAD -- ${quotePosixShellArg(file)}`,
      `git diff --cached -- ${quotePosixShellArg(file)}`,
    ])
    for (const command of commands) await checkInspection(shell(command))
    expect(await Bun.file(file).text()).toBe("uncommitted work\n")
    expect(await gitAt(cwd, "show", `:${name}`)).toBe("staged work\n")
  })

  test("cleanup and stash denials lead to inspection without a temporary commit", async () => {
    const { shell } = await fixture()
    // These strings are hook payloads only. Never run the blocked operations.
    const clean = denial(await commandGuard(shell("git clean -n")))
    expect(clean).not.toContain("git clean -n")
    expect(clean).toContain("git status --short --untracked-files=all")
    await checkInspection(shell("git status --short --untracked-files=all"))
    const stash = denial(await commandGuard(shell("git stash push")))
    expect(stash).not.toContain("wip:")
    expect(stash).toContain("git status --short --branch")
    expect(stash).toContain("/prune-branches")
    await checkInspection(shell("git status --short --branch"))
  })

  test("branch discovery and the trunk recovery command survive all three branch gates", async () => {
    const { cwd, shell } = await fixture({ trunkMode: true })
    await gitAt(cwd, "update-ref", "refs/remotes/origin/dev", "HEAD")
    await gitAt(cwd, "switch", "-c", "prior")
    const attempted = shell("git checkout -b new")
    const advice = denial(await trunkGate(attempted))
    expect(advice).toContain("git switch main")
    expect(denial(await branchIntent(attempted))).toContain("git branch --show-current")
    await checkInspection(shell("git branch --show-current"))
    const recovery = shell("git switch main")
    for (const gate of [branchIntent, trunkGate, evaluateGitFlowGate])
      expect(await gate(recovery)).toEqual({})
    await gitAt(cwd, "switch", "main")
    expect((await gitAt(cwd, "branch", "--show-current")).trim()).toBe("main")
  })

  test("a linked branch on trunk needs integration and verified primary delivery", async () => {
    const { cwd: primary, session } = await fixture({ trunkMode: true })
    const linked = join(session._taskHome, "linked")
    const remote = join(session._taskHome, "origin.git")
    await gitAt(primary, "init", "--bare", remote)
    await gitAt(primary, "remote", "add", "origin", remote)
    await gitAt(primary, "push", "-u", "origin", "main")
    await gitAt(primary, "worktree", "add", "-b", "existing", linked)
    const peers = spyOn(ownership, "resolvePeerHeldFiles").mockResolvedValue({
      known: true,
      files: [],
    })
    const input = {
      ...session,
      cwd: linked,
      _effectiveSettings: { trunkMode: true, nonDefaultBranchGate: true },
    }
    const check = () => evaluateStopNonDefaultBranch(input)
    try {
      await Bun.write(join(linked, "change.txt"), "work")
      expect(JSON.stringify(await check())).toContain("Preserve uncommitted")
      await commitFile(linked, "change.txt", "work")
      const advice = JSON.stringify(await check())
      expect(advice).toContain("swiz worktree mainline .")
      expect(advice).not.toMatch(/git checkout main|git switch main/)
      await gitAt(primary, "merge", "--ff-only", "existing")
      expect(JSON.stringify(await check())).toContain("/push in the primary checkout")
      await gitAt(primary, "push", "origin", "main")
      expect(await check()).toEqual({})
      expect(await collectGitWorkflowStop(input)).toEqual({ kind: "ok" })
      const branch = {
        cwd: linked,
        branch: "existing",
        defaultBranch: "main",
        defaultRemoteRef: "main",
        forkTopology: null,
      }
      await commitFile(primary, "later.txt", "later")
      expect(await getGitMergeState(branch)).toBeNull()
      await commitFile(linked, "unique.txt", "new work")
      expect(await getGitMergeState(branch)).toEqual({ conflictCount: 0, behindCount: 1 })
      peers.mockResolvedValue({ known: true, files: ["peer.txt"] })
      expect(JSON.stringify(await check())).toContain("peer.txt")
    } finally {
      peers.mockRestore()
    }
  })

  test("the full stop plan, short action and quality failure agree on strict main", async () => {
    const settings = { collaborationMode: "solo", strictNoDirectMain: true, trunkMode: false }
    const { cwd, session } = await fixture(settings)
    await Bun.write(join(cwd, "mine.txt"), "work")
    const planning = await evaluatePretooluseDirtyWorktreeGate({
      ...session,
      tool_name: "TaskUpdate",
      tool_input: { taskId: "1", status: "in_progress" },
    })
    expect(JSON.stringify(planning)).toContain("integration base")
    expect(JSON.stringify(planning)).not.toContain("git checkout -b")
    const discovery = spyOn(ownership, "resolveSessionFileOwnershipResult")
    try {
      discovery.mockResolvedValue({ known: false, reason: "store-unavailable" })
      const hold = await collectGitWorkflowStop({ ...session, _effectiveSettings: settings })
      if (hold.kind !== "block" || !hold.action) throw new Error(JSON.stringify(hold))
      expect(renderStopAction(hold.action)).toContain("store-unavailable")
      expect(JSON.stringify(hold.steps)).not.toMatch(/git switch|git push|git add|git commit/)
      discovery.mockResolvedValue({
        known: true,
        ownership: { editedByUs: ["mine.txt"], editedByOthers: [], unattributed: [] },
      })
      const stop = await collectGitWorkflowStop({ ...session, _effectiveSettings: settings })
      if (stop.kind !== "block" || !stop.action) throw new Error(JSON.stringify(stop))
      const quality = await qualityResultsResponse(
        [{ status: "failed", command: "bun run lint", output: "lint error" }],
        { cwd, settings }
      )
      for (const message of [
        stop.summary,
        JSON.stringify(stop.steps),
        renderStopAction(stop.action),
        JSON.stringify(quality),
      ]) {
        expect(message).toContain("feature branch")
        expect(message).not.toMatch(/git push origin main|Push to `main`|git add \./)
      }
      expect(stop.willNeedPush).toBe(false)
    } finally {
      discovery.mockRestore()
    }
  })
})
