import { describe, expect, spyOn, test } from "bun:test"
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { runWorktree } from "../src/commands/worktree.ts"
import { hookOutputSchema } from "../src/schemas.ts"
import { renderStopAction } from "../src/stop-actions.ts"
import { gitAt } from "../src/utils/git-worktree-state.ts"
import * as ownership from "../src/utils/session-file-ownership.ts"
import * as taskIo from "../src/utils/session-task-io.ts"
import { quotePosixShellArg } from "../src/utils/shell-patterns.ts"
import { commitFile, useTempDir } from "../src/utils/test-utils.ts"
import post from "./posttooluse-detached-head.ts"
import pre from "./pretooluse-detached-head.ts"
import { evaluatePretooluseRequireTasks } from "./pretooluse-require-tasks.ts"
import { evaluatePretooluseTrunkModeBranchGate as branchGate } from "./pretooluse-trunk-mode-branch-gate.ts"
import { collectGitWorkflowStop, evaluateStopGitStatus } from "./stop-git-status/evaluate.ts"
import { qualityResultsResponse } from "./stop-quality-checks.ts"

const tmp = useTempDir("swiz-recovery-")
const shell = (cwd: string, command: string) => ({
  cwd,
  tool_name: "Bash",
  tool_input: { command },
})
const stop = (cwd: string) => collectGitWorkflowStop({ cwd, session_id: "self" })

async function fixture(policy: Record<string, unknown> = { trunkMode: true }) {
  const root = await realpath(await tmp.create())
  const primary = join(root, "primary")
  const linked = join(root, "agent's checkout")
  await gitAt(root, "init", "-b", "trunk", primary)
  await gitAt(primary, "config", "user.name", "Test")
  await gitAt(primary, "config", "user.email", "test@example.com")
  await gitAt(primary, "config", "commit.gpgsign", "false")
  await gitAt(primary, "config", "tag.gpgsign", "false")
  await gitAt(primary, "config", "core.fsmonitor", "false")
  await commitFile(primary, ".gitignore", ".swiz/\n")
  await Bun.write(
    join(primary, ".swiz/config.json"),
    JSON.stringify({ defaultBranch: "trunk", ...policy })
  )
  return { primary, linked, root }
}

async function next(cwd: string) {
  const result = await stop(cwd)
  if (result.kind !== "block" || !result.action) throw new Error(JSON.stringify(result))
  return renderStopAction(result.action)
}

async function context(hook: typeof pre, cwd: string, command: string) {
  const output = hookOutputSchema.parse(await hook.run(shell(cwd, command)))
  expect(output.decision).toBeUndefined()
  expect(output.hookSpecificOutput?.permissionDecision).toBeUndefined()
  return output.hookSpecificOutput?.additionalContext ?? ""
}

describe("Git recovery workflows", () => {
  test("preserves a detached trunk tip before recommending a free existing default branch", async () => {
    const { primary } = await fixture()
    await gitAt(primary, "switch", "--detach", "HEAD")
    await commitFile(primary, "mine.txt", "saved")
    const tip = (await gitAt(primary, "rev-parse", "HEAD")).trim()
    const sha = tip.slice(0, 12)
    const tag = `git tag rescue-${sha} ${tip} -m "Preserve detached work"`
    const attach = "git switch --no-guess trunk"
    const denied = hookOutputSchema.parse(
      await branchGate(shell(primary, "git switch -c recovery"))
    )
    expect(denied.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(denied.systemMessage).toContain(tag)
    expect(denied.systemMessage).toContain(attach)
    const pr = hookOutputSchema.parse(await branchGate(shell(primary, "gh pr create --fill")))
    expect(pr.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(pr.systemMessage).toContain(tag)
    expect(pr.systemMessage).toContain(attach)
    expect(await next(primary)).toContain(tag)
    expect(await gitAt(primary, "tag", "--list")).toBe("")
    expect(await branchGate(shell(primary, tag))).toEqual({})
    await gitAt(primary, "tag", `rescue-${sha}`, tip, "-m", "Preserve detached work")
    expect(await next(primary)).toContain(attach)
    expect(await branchGate(shell(primary, attach))).toEqual({})
    await gitAt(primary, "switch", "--no-guess", "trunk")
    expect((await gitAt(primary, "rev-parse", `rescue-${sha}^{commit}`)).startsWith(sha)).toBe(true)
    expect((await stop(primary)).kind).toBe("ok")
  })

  test("routes a detached linked checkout through preview, integration and primary delivery", async () => {
    const { primary, linked, root } = await fixture()
    const remote = join(root, "origin.git")
    await gitAt(root, "init", "--bare", remote)
    await gitAt(primary, "remote", "add", "origin", remote)
    await gitAt(primary, "push", "-u", "origin", "trunk")
    await gitAt(primary, "worktree", "add", "--detach", linked, "HEAD")
    await commitFile(linked, "mine.txt", "keep this")
    const preview = `swiz worktree mainline ${quotePosixShellArg(linked)}`
    for (const hook of [pre, post]) {
      const advice = await context(hook, primary, `git -C ${quotePosixShellArg(linked)} commit`)
      expect(advice).toContain(preview)
      expect(advice).not.toMatch(/git switch|--apply|git push/)
    }
    expect(await next(linked)).toContain("swiz worktree mainline .")
    const initial = await gitAt(primary, "rev-parse", "HEAD")
    expect(await runWorktree(["mainline", "."], linked)).toContain("--apply")
    expect(await gitAt(primary, "rev-parse", "HEAD")).toBe(initial)
    await runWorktree(["mainline", ".", "--apply"], linked)
    expect(await next(linked)).toContain("/push in the primary checkout")
    await gitAt(primary, "push", "-u", "origin", "trunk:archive/trunk")
    expect(await next(linked)).toContain("confirm tracking")
    await gitAt(primary, "push", "-u", "origin", "trunk")
    expect(await stop(linked)).toEqual({ kind: "ok" })
    expect(
      await evaluateStopGitStatus({
        cwd: linked,
        session_id: "self",
        _effectiveSettings: { autoContinue: true },
      })
    ).toEqual({})
    expect(await gitAt(linked, "branch", "--show-current")).toBe("")
    expect(await gitAt(linked, "rev-parse", "HEAD")).toBe(await gitAt(primary, "rev-parse", "HEAD"))
  })

  test("never excuses untracked, staged, hidden or abandoned linked work", async () => {
    const { primary, linked } = await fixture()
    await gitAt(primary, "worktree", "add", "--detach", linked, "HEAD")
    expect(await stop(linked)).toEqual({ kind: "ok" })
    expect(JSON.stringify(await collectGitWorkflowStop({ cwd: linked }))).toContain(
      "missing-session"
    )
    await gitAt(linked, "config", "status.showUntrackedFiles", "no")
    await Bun.write(join(linked, "draft.txt"), "local")
    expect(await next(linked)).toContain("/commit")
    await gitAt(linked, "add", "draft.txt")
    const held = spyOn(ownership, "resolvePeerHeldFiles")
    try {
      held.mockResolvedValue({ known: false, reason: "store-unavailable" })
      expect(await next(linked)).toContain("untouched")
      held.mockResolvedValue({ known: true, files: ["draft.txt"] })
      expect(await next(linked)).toContain("untouched")
      held.mockResolvedValue({ known: true, files: [] })
      expect(await next(linked)).toContain("/commit")
    } finally {
      held.mockRestore()
    }
    await gitAt(linked, "commit", "-m", "save draft")
    const tip = (await gitAt(linked, "rev-parse", "HEAD")).trim()
    await gitAt(linked, "switch", "--detach", "trunk")
    expect(await next(linked)).toContain(tip.slice(0, 12))
    await gitAt(linked, "tag", "kept", tip)
    expect(await stop(linked)).toEqual({ kind: "ok" })
    await gitAt(linked, "update-index", "--assume-unchanged", ".gitignore")
    await Bun.write(join(linked, ".gitignore"), "draft")
    expect(await next(linked)).toContain("git ls-files -v")
    expect(await Bun.file(join(linked, ".gitignore")).text()).toBe("draft")
  })

  test("never recommends evicting another checkout from trunk", async () => {
    const { primary, linked } = await fixture()
    await gitAt(primary, "switch", "--detach", "HEAD")
    await gitAt(primary, "worktree", "add", linked, "trunk")
    const hint = await next(primary)
    expect(hint).toContain("swiz worktree list")
    expect(hint).not.toMatch(/git switch|--force|--ignore-other-worktrees/)
  })

  test.each(["commit", "delivery"])(
    "keeps %s advice scoped to owned detached edits",
    async (mode) => {
      const { primary } = await fixture()
      await gitAt(primary, "switch", "--detach", "HEAD")
      await Bun.write(join(primary, "mine.txt"), "draft")
      const discovery = spyOn(ownership, "resolveSessionFileOwnershipResult").mockResolvedValue({
        known: true,
        ownership: { editedByUs: ["mine.txt"], editedByOthers: [], unattributed: [] },
      })
      const create = spyOn(taskIo, "createSessionTask").mockResolvedValue(undefined)
      try {
        const result = hookOutputSchema.parse(
          await evaluateStopGitStatus({
            cwd: primary,
            session_id: "self",
            _stopContinuationMode: mode,
          })
        )
        expect(result.decision).toBe("block")
        expect(result.reason).toContain("/commit only for your own edits")
        expect(result.reason).not.toMatch(/git (add \.|push|switch|pull)|set-upstream/)
      } finally {
        create.mockRestore()
        discovery.mockRestore()
      }
    }
  )

  test("keeps an interrupted cherry-pick in the affected linked checkout", async () => {
    const { primary, linked } = await fixture()
    await gitAt(primary, "worktree", "add", "--detach", linked, "HEAD")
    await commitFile(primary, "conflict.txt", "trunk")
    await commitFile(linked, "conflict.txt", "detached")
    await expect(gitAt(linked, "cherry-pick", "trunk")).rejects.toThrow()
    for (const hook of [pre, post]) {
      const hint = await context(hook, linked, "git add conflict.txt")
      expect(hint).toContain("cherry-pick is in progress")
      expect(hint).not.toMatch(/git (tag|switch|checkout)|mainline/)
    }
    expect(await gitAt(linked, "status", "--porcelain")).toContain("AA conflict.txt")
  })

  test("requires inspection when trunk and review policies conflict", async () => {
    const { primary, linked } = await fixture({ collaborationMode: "team" })
    await gitAt(primary, "worktree", "add", "--detach", linked, "HEAD")
    await Bun.write(join(linked, ".swiz/config.json"), JSON.stringify({ trunkMode: true }))
    const hint = await next(linked)
    expect(hint).toContain("swiz settings show --project")
    expect(hint).not.toMatch(/git switch|mainline|\/push/)
  })

  test.each([{ strictNoDirectMain: true }, { collaborationMode: "team" }])(
    "keeps the review path for %p",
    async (policy) => {
      const { primary, linked } = await fixture(policy)
      await gitAt(primary, "worktree", "add", "--detach", linked, "HEAD")
      const hint = await next(linked)
      expect(hint).toContain("feature branch")
      expect(hint).toContain("PR")
      expect(hint).not.toContain("mainline")
      expect(await context(pre, linked, "git add draft.txt")).toContain("PR")
    }
  )

  test("read-only recovery stays available with an empty task queue, writes still need tasks", async () => {
    const { primary, root } = await fixture()
    await Bun.write(join(primary, "CLAUDE.md"), "Project")
    const input = { _agent: "claude", _taskHome: root, session_id: crypto.randomUUID() }
    const check = (command: string) =>
      evaluatePretooluseRequireTasks({ ...input, ...shell(primary, command) })
    for (const command of [
      "git branch -a --contains HEAD",
      "git tag --points-at HEAD",
      "git reflog show HEAD",
      "git symbolic-ref -q HEAD",
      "swiz worktree list",
      "swiz worktree mainline .",
    ])
      expect(await check(command)).toEqual({})
    const write = hookOutputSchema.parse(await check("git tag rescue HEAD"))
    expect(write.hookSpecificOutput?.permissionDecision).toBe("deny")
  })

  test("quality failures never claim a detached checkout is on trunk", async () => {
    const { primary } = await fixture()
    await gitAt(primary, "switch", "--detach", "HEAD")
    const result = await qualityResultsResponse(
      [{ status: "failed", command: "bun run lint", output: "lint error" }],
      { cwd: primary, settings: { trunkMode: true } }
    )
    expect(JSON.stringify(result)).toContain("Preserve")
    expect(JSON.stringify(result)).not.toMatch(/You are on|git switch|Push to/)
  })
})
