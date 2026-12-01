import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { hookOutputSchema } from "../src/schemas.ts"
import { gitLfsPreflightAdvice, gitLfsRecoveryAdvice } from "../src/utils/git-lfs-setup.ts"
import { useTempDir } from "../src/utils/test-utils.ts"
import postHook from "./posttooluse-dependency-setup.ts"
import preHook from "./pretooluse-dependency-setup.ts"

const tmp = useTempDir("swiz-lfs-setup-")
const lockingWarning = 'Remote "origin" does not support the Git LFS locking API.'
const cacheDenied =
  "initiailization of cache directory /repo/.git/lfs/cache/locks/refs/heads/topic failed: directory creation failed: mkdir /repo/.git/lfs/cache/locks/refs/heads/topic: operation not permitted"

test("identifies the real shared-cache denial beside an unsupported-locking warning", async () => {
  const output = hookOutputSchema.parse(
    await postHook.run({
      tool_name: "Bash",
      tool_input: { command: "git -C '/worktree with spaces' push origin topic" },
      tool_response: {
        exit_code: 1,
        stderr: `${lockingWarning}\n${cacheDenied}\nhusky - pre-push script failed (code 2)`,
      },
    })
  )
  const context = output.hookSpecificOutput?.additionalContext ?? ""
  expect(context).toContain("Git LFS hit a filesystem permission denial")
  expect(context).toContain("git rev-parse --git-common-dir")
  expect(context).toContain("do not change lfs.*.locksverify")
  expect(context).toContain("unchanged normal Git command")
  expect(context).not.toContain("/repo/.git/lfs")
})

test.each([
  ["git push origin topic", "git-lfs: command not found", "executable is unavailable"],
  ["git lfs pull", "git: 'lfs' is not a git command", "executable is unavailable"],
  [
    "git-lfs fetch",
    "batch response: Git LFS authorization error: 403 Forbidden",
    "authentication or access failed",
  ],
  [
    "git checkout topic",
    "Error downloading object: smudge error: git-lfs filter failed",
    "could not materialize",
  ],
  ["git worktree add ../topic", "LFS object does not exist on the server", "could not materialize"],
  ["git checkout topic", "git-lfs: smudge error: object not found", "could not materialize"],
  ["env CI=1 sh -c 'git push origin topic'", cacheDenied, "filesystem permission denial"],
])("classifies LFS failures for %s", (command, output, expected) => {
  expect(gitLfsRecoveryAdvice(command!, output!).join("\n")).toContain(expected!)
})

test.each([
  ["git push origin topic", `${lockingWarning}\nEverything up-to-date`],
  ["git push origin topic", "Uploading LFS objects: 100% (1/1), done."],
  [
    "git push origin topic",
    "Uploading LFS objects: done.\nfatal: Authentication failed for Git remote",
  ],
  ["git push origin topic", "unrelated path: operation not permitted"],
  ["echo 'git push origin topic'", cacheDenied],
  ["git log --grep push", cacheDenied],
  ["git -c alias.test=push status", cacheDenied],
])("does not mistake warnings or unrelated commands for failure: %s", (command, output) => {
  expect(gitLfsRecoveryAdvice(command!, output!)).toEqual([])
})

test("warns about shared LFS paths before a push from a linked worktree", async () => {
  const root = await tmp.create()
  await Bun.write(join(root, ".git"), "gitdir: /shared/repository/.git/worktrees/topic\n")
  await Bun.write(join(root, ".gitattributes"), "*.png filter=lfs diff=lfs merge=lfs -text\n")
  const output = hookOutputSchema.parse(
    await preHook.run({
      tool_name: "Bash",
      cwd: root,
      tool_input: { command: "git push origin topic" },
    })
  )
  expect(output.hookSpecificOutput?.permissionDecision).toBe("allow")
  expect(output.systemMessage).toContain("shared Git directory")
  expect(output.systemMessage).toContain("normal pre-push hook")
  expect(await Bun.file(join(root, ".git")).text()).toBe(
    "gitdir: /shared/repository/.git/worktrees/topic\n"
  )
})

test("does not claim LFS configuration for a different or untracked checkout", async () => {
  const root = await tmp.create()
  await mkdir(join(root, ".git"))
  await Bun.write(join(root, ".gitattributes"), "# *.png filter=lfs\n*.txt text\n")
  expect(await gitLfsPreflightAdvice("git push origin topic", root)).toEqual([])
  await Bun.write(join(root, ".gitattributes"), "*.png filter=lfs\n")
  for (const command of [
    "git -C /other push",
    "git -C/other push",
    "GIT_DIR=/other/.git git push",
    "cd /other && git push",
    "env -C /other git push",
    "echo 'git push'",
  ])
    expect(await gitLfsPreflightAdvice(command, root)).toEqual([])
})

test("direct LFS writes receive guidance but read-only diagnostics remain quiet", async () => {
  const root = await tmp.create()
  for (const command of ["git lfs pull", "git lfs install --local", "git-lfs fetch"])
    expect((await gitLfsPreflightAdvice(command, root)).join("\n")).toContain(
      "shared Git directory"
    )
  for (const command of [
    "git lfs env",
    "git lfs version",
    "git lfs logs last",
    "git lfs install --help",
  ])
    expect(await gitLfsPreflightAdvice(command, root)).toEqual([])
})
