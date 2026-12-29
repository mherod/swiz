import { describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { bundledHookManifest, hookIdentifier } from "../src/manifest.ts"
import { hookOutputSchema, type ToolHookInput } from "../src/schemas.ts"
import {
  buildBranchStateSystemMessage,
  buildGitContextLine,
} from "../src/utils/git-context-messages.ts"
import { makeTempGitRepo, runGit, useTempDir } from "../src/utils/test-utils.ts"
import post from "./posttooluse-detached-head.ts"
import periodic from "./posttooluse-git-context.ts"
import pre from "./pretooluse-detached-head.ts"

const tmp = useTempDir("swiz-detached-context-")
const shell = (cwd: string, command: string) => ({
  cwd,
  tool_name: "Bash",
  tool_input: { command },
})

async function advice(hook: typeof pre, input: ToolHookInput) {
  const output = hookOutputSchema.parse(await hook.run(input))
  const specific = output.hookSpecificOutput
  expect(output.decision).toBeUndefined()
  expect(specific?.permissionDecision).toBeUndefined()
  expect(specific?.updatedInput).toBeUndefined()
  expect(specific?.hookEventName).toBe(hook === pre ? "PreToolUse" : "PostToolUse")
  expect(specific?.additionalContext).toBeTruthy()
  return specific?.additionalContext ?? ""
}

describe("detached HEAD tool context", () => {
  test("registers both hooks independently of the periodic status cooldown", () => {
    for (const hook of [pre, post]) {
      const groups = bundledHookManifest.filter((group) => group.event === hook.event)
      expect(groups.flatMap((group) => group.hooks.map(hookIdentifier))).toContain(
        `${hook.name}.ts`
      )
      expect(hook.cooldownSeconds).toBeUndefined()
    }
    expect(post.runDuringSkills).toBe(true)
  })

  test("warns before an explicit detach, then tracks commits and reattachment immediately", async () => {
    const cwd = await makeTempGitRepo(tmp)
    const branch = await runGit(cwd, ["branch", "--show-current"])
    const detach = shell(cwd, "git switch --detach HEAD")
    expect(await advice(pre, detach)).toContain("git show")
    expect(await post.run(detach)).toEqual({})
    await runGit(cwd, ["switch", "--detach", "HEAD"])
    const original = await runGit(cwd, ["rev-parse", "--short=12", "HEAD"])
    expect(await advice(post, detach)).toContain(original)

    const commit = shell(cwd, "git commit --allow-empty -m kept")
    expect(await advice(pre, commit)).toContain("advance a branch")
    await runGit(cwd, ["commit", "--allow-empty", "-m", "kept"])
    const latest = await runGit(cwd, ["rev-parse", "--short=12", "HEAD"])
    expect(latest).not.toBe(original)
    const context = await advice(post, commit)
    expect(context).toContain(latest)
    expect(context).toContain("git branch -a --contains HEAD")
    expect(context).toContain(`git tag rescue-${latest} ${latest}`)
    expect(await runGit(cwd, ["branch", "--show-current"])).toBe("")
    expect(await runGit(cwd, ["tag", "--list"])).toBe("")
    await runGit(cwd, ["tag", "kept", "HEAD"])
    await runGit(cwd, ["switch", branch])
    expect(await post.run(shell(cwd, `git switch ${branch}`))).toEqual({})
  })

  test("distinguishes checkout flags from paths, documentation and ordinary commands", async () => {
    const cwd = await makeTempGitRepo(tmp)
    for (const command of [
      "git checkout -- --detach",
      "git checkout HEAD~1 -- package.json",
      "git checkout -b feature HEAD~1",
      "git switch main",
      "echo 'git switch -d HEAD'",
    ]) {
      expect(await pre.run(shell(cwd, command))).toEqual({})
    }
    for (const command of [
      "git checkout -d HEAD",
      "git checkout HEAD~1",
      "git checkout abc1234",
      "git worktree add --detach ../review HEAD",
    ]) {
      expect(await advice(pre, shell(cwd, command))).toContain("detached HEAD")
    }
  })

  test("protects both commits and uncommitted edits in the actual linked checkout", async () => {
    const cwd = await makeTempGitRepo(tmp)
    const linked = join(await tmp.create(), "review checkout")
    await runGit(cwd, ["worktree", "add", "--detach", linked, "HEAD"])
    await Bun.write(join(linked, "mine.txt"), "keep me")
    const before = await runGit(linked, ["status", "--porcelain"])
    expect(before).toContain("mine.txt")
    const creation = shell(cwd, `git worktree add --detach "${linked}" HEAD`)
    expect(await advice(post, creation)).toContain("review checkout")
    const removal = shell(cwd, `git worktree remove --force "${linked}"`)
    const warning = await advice(pre, removal)
    expect(warning).toContain("review checkout")
    expect(warning).toContain("preserve needed commits")
    expect(warning).toContain("untracked")
    expect(await post.run(removal)).toEqual({})
    for (const input of [
      { cwd, tool_name: "Write", tool_input: { file_path: join(linked, "mine.txt") } },
      {
        cwd: linked,
        tool_name: "functions.apply_patch",
        tool_input: { input: "*** Update File: mine.txt" },
      },
      {
        cwd: linked,
        tool_name: "functions.exec",
        tool_input: { code: "await tools.apply_patch(patch)" },
      },
      shell(cwd, `git -C "${linked}" switch main`),
      { cwd, tool_name: "exec_command", tool_input: { workdir: linked, cmd: "git add mine.txt" } },
      {
        cwd,
        tool_name: "functions.exec",
        tool_input: {
          code: `await tools.exec_command({cmd: "git add mine.txt", workdir: "${linked}"})`,
        },
      },
    ]) {
      for (const hook of [pre, post]) {
        const context = await advice(hook, input)
        if (input.cwd !== linked) expect(context).toContain("review checkout")
        expect(context).toContain("staged, unstaged and untracked")
        expect(context).toContain("git status")
      }
    }
    expect(await pre.run(shell(linked, `git -C "${cwd}" commit`))).toEqual({})
    expect(await runGit(linked, ["status", "--porcelain"])).toBe(before)
  })

  test("leaves rebases and bisects in place", async () => {
    const cwd = await makeTempGitRepo(tmp)
    await runGit(cwd, ["switch", "--detach", "HEAD"])
    await Bun.write(join(cwd, ".git", "BISECT_LOG"), "bisect")
    for (const hook of [pre, post]) {
      const context = await advice(hook, shell(cwd, "git bisect good"))
      expect(context).toContain("bisect is in progress")
      expect(context).not.toMatch(/git (switch|tag|checkout)/)
    }
    const linked = join(await tmp.create(), "linked")
    await runGit(cwd, ["worktree", "add", "--detach", linked, "HEAD"])
    const gitDir = await runGit(linked, ["rev-parse", "--absolute-git-dir"])
    expect(gitDir).toBeTruthy()
    await mkdir(join(gitDir, "rebase-merge"))
    for (const hook of [pre, post]) {
      const context = await advice(hook, { cwd: linked, tool_name: "Edit", tool_input: {} })
      expect(context).toContain("rebase is in progress")
      expect(context).not.toMatch(/bisect|git (switch|tag|checkout)/)
    }
  })

  test("stays silent on ordinary branches, outside repos, without cwd and on read-only calls", async () => {
    const cwd = await makeTempGitRepo(tmp)
    const outside = await tmp.create()
    for (const hook of [pre, post]) {
      expect(await hook.run(shell(cwd, "git commit"))).toEqual({})
      expect(await hook.run(shell(outside, "git switch --detach HEAD"))).toEqual({})
      expect(await hook.run({ tool_name: "Write", tool_input: {} })).toEqual({})
    }
    await runGit(cwd, ["switch", "--detach", "HEAD"])
    for (const hook of [pre, post]) {
      expect(await hook.run({ cwd, tool_name: "Read", tool_input: {} })).toEqual({})
      expect(await hook.run(shell(cwd, "git status && git log -1"))).toEqual({})
      for (const read of [
        "git branch -a --contains HEAD",
        "git branch --show-current",
        "git tag --list",
        "git tag --points-at HEAD",
      ]) {
        expect(await hook.run(shell(cwd, read))).toEqual({})
      }
      expect(await hook.run(shell(cwd, "git -C missing commit"))).toEqual({})
      expect(
        await hook.run({
          cwd,
          tool_name: "functions.exec",
          tool_input: { code: "text('tools.apply_patch(patch)')" },
        })
      ).toEqual({})
    }
  })

  test("immediate and periodic hooks give one advisory without losing ownership", async () => {
    const cwd = await makeTempGitRepo(tmp)
    await runGit(cwd, ["switch", "--detach", "HEAD"])
    const input = shell(cwd, "git switch --detach HEAD")
    expect(await advice(post, input)).toContain("Detached HEAD")
    expect(await periodic.run(input)).toEqual({})
    await Bun.write(join(cwd, "dirty.txt"), "draft")
    const edit = { cwd, tool_name: "Write", tool_input: { file_path: "dirty.txt" } }
    const detail = await advice(post, edit)
    expect(detail).toContain("Detached HEAD")
    const ownership = await advice(periodic, edit)
    expect(ownership).toContain("dirty.txt")
    expect(ownership).not.toMatch(/detached|branch or tag|commit directly/i)
  })

  test("periodic context does not tell an agent to commit to a detached branch", async () => {
    const cwd = await makeTempGitRepo(tmp)
    await runGit(cwd, ["switch", "--detach", "HEAD"])
    await Bun.write(join(cwd, "pending.txt"), "pending")
    const context = await advice(periodic, {
      ...shell(cwd, "git status"),
      _effectiveSettings: { collaborationMode: "solo", trunkMode: true, strictNoDirectMain: false },
    })
    expect(context).toContain("1 uncommitted file")
    expect(context.match(/advance a branch/g)).toHaveLength(1)
    expect(context).not.toMatch(/set an upstream|commit directly|git switch -c|push directly/)
  })

  test.each(["(detached)", "detached@c0ffee0"])(
    "handles %s without branch directives",
    (branch) => {
      const status = {
        branch,
        total: 1,
        modified: 1,
        added: 0,
        deleted: 0,
        untracked: 0,
        lines: ["work"],
        ahead: 0,
        behind: 0,
        upstream: null,
        upstreamGone: false,
      }
      const settings = { collaborationMode: "solo", trunkMode: true, strictNoDirectMain: false }
      for (const context of [
        buildGitContextLine(status, settings),
        buildBranchStateSystemMessage(status, settings),
      ]) {
        expect(context).toContain("branch or tag")
        expect(context).not.toMatch(/set an upstream|commit .*directly|git switch -c|push directly/)
      }
    }
  )
})
