import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { mkdir, symlink, utimes } from "node:fs/promises"
import { join } from "node:path"
import { memoryCommand } from "../src/commands/memory.ts"
import * as home from "../src/home.ts"
import { canonicalizePath } from "../src/project-identity.ts"
import { isProjectMemoryPath, resolveProjectMemory } from "../src/project-memory.ts"
import { getProviderAdapter } from "../src/provider-adapters.ts"
import { hookOutputSchema, stopHookOutputSchema } from "../src/schemas.ts"
import { runGit, useTempDir } from "../src/utils/test-utils.ts"
import { evaluatePosttooluseMemorySize } from "./posttooluse-memory-size.ts"
import { evaluateClaudeMdUpdateMemoryGate } from "./pretooluse-claude-md-update-memory-gate.ts"
import editGate from "./pretooluse-claude-md-word-limit.ts"
import { evaluatePretooluseClaudeWordLimit } from "./pretooluse-claude-word-limit.ts"
import { evaluatePretooluseUpdateMemoryEnforcement } from "./pretooluse-update-memory-enforcement.ts"
import { evaluateStopMemorySize, loadIndex } from "./stop-memory-size.ts"
import { evaluateStopMemoryUpdateReminder } from "./stop-memory-update-reminder.ts"

const tmp = useTempDir("swiz-memory-guides-")
afterEach(() => mock.restore())

async function fixture() {
  const base = canonicalizePath(await tmp.create())
  const root = join(base, "repo")
  const scope = join(root, "package one")
  const cwd = join(scope, "src")
  await mkdir(cwd, { recursive: true })
  await runGit(root, ["init", "-q"])
  spyOn(home, "getHomeDir").mockReturnValue(base)
  spyOn(home, "getHomeDirWithFallback").mockReturnValue(base)
  spyOn(home, "getHomeDirOrNull").mockReturnValue(base)
  await Bun.write(
    join(root, ".swiz/config.json"),
    JSON.stringify({ memoryLineThreshold: 2, memoryWordThreshold: 3 })
  )
  const stop = { cwd, session_id: crypto.randomUUID() }
  async function push(command = "git push origin main", start = cwd) {
    const response = await evaluatePretooluseClaudeWordLimit({
      cwd: start,
      tool_name: "Bash",
      tool_input: { command },
    })
    return hookOutputSchema.parse(response).hookSpecificOutput
  }
  return { base, root, scope, cwd, stop, push }
}

async function oldGuide(path: string, text = "one two\nthree\nfour\n") {
  await Bun.write(path, text)
  const old = new Date(Date.now() - 60 * 60_000)
  await utimes(path, old, old)
}

test("the nearest guide wins before filename priority, including a git -C push", async () => {
  const { base, root, scope, cwd, push, stop } = await fixture()
  await oldGuide(join(base, "AGENTS.md"))
  expect((await push())?.permissionDecision).not.toBe("deny")
  await oldGuide(join(root, "AGENTS.md"))
  const local = join(scope, "CLAUDE.md")
  await oldGuide(local, "one two three\n")
  await oldGuide(join(cwd, "unrelated/CLAUDE.md"))
  expect((await push())?.permissionDecision).not.toBe("deny")
  expect(await evaluateStopMemorySize(stop)).toEqual({})
  await oldGuide(local)
  expect(
    (await push('git -C "package one/src" push origin main', root))?.permissionDecisionReason
  ).toContain(local)
  expect(stopHookOutputSchema.parse(await evaluateStopMemorySize(stop)).reason).toContain(local)
})

test("an independent CLAUDE.md is neither policy nor evidence of a recent update", async () => {
  const { cwd, stop, push } = await fixture()
  const agents = join(cwd, "AGENTS.md")
  const claude = join(cwd, "CLAUDE.md")
  await oldGuide(agents)
  await Bun.write(claude, "recent")
  const memory = (await resolveProjectMemory(cwd))!
  expect(memory.rules).toBe(agents)
  expect(isProjectMemoryPath(claude, memory)).toBe(false)
  expect((await push())?.permissionDecisionReason).toContain(agents)
  expect(stopHookOutputSchema.parse(await evaluateStopMemorySize(stop)).reason).toContain(agents)
  expect(stopHookOutputSchema.parse(await evaluateStopMemoryUpdateReminder(stop)).decision).toBe(
    "block"
  )
  await oldGuide(claude)
  await Bun.write(agents, "fresh")
  expect((await push())?.permissionDecision).not.toBe("deny")
  expect(await evaluateStopMemoryUpdateReminder(stop)).toEqual({})
  expect(await evaluateStopMemorySize(stop)).toEqual({})
})

test.each(["AGENTS.md", "CLAUDE.md"])(
  "counts only the physical %s for a linked pair",
  async (name) => {
    const { cwd, scope, stop, push } = await fixture()
    const other = name === "AGENTS.md" ? "CLAUDE.md" : "AGENTS.md"
    const guide = join(scope, name)
    const alias = join(scope, other)
    await oldGuide(guide)
    await symlink(`./${name}`, alias)
    const memory = (await resolveProjectMemory(cwd))!
    expect(memory.rules).toBe(guide)
    expect(isProjectMemoryPath(alias, memory)).toBe(true)
    for (const provider of ["codex", "claude"]) {
      const sources = await getProviderAdapter(provider)!.getMemorySources(scope)
      expect(sources.filter((s) => s.label === "Project rules").map((s) => s.path)).toEqual([guide])
    }
    expect((await push())?.permissionDecisionReason).toContain(guide)
    for (let i = 0; i < 2; i++) {
      const { reason } = stopHookOutputSchema.parse(await evaluateStopMemorySize(stop))
      expect(reason?.split(guide)).toHaveLength(2)
      expect(reason).not.toContain(alias)
      expect(reason).toContain("3 lines (threshold: 2), 4 words (threshold: 3)")
      expect(Object.keys(await loadIndex(cwd))).toEqual([guide])
    }
    const input = {
      cwd,
      tool_name: "Edit",
      tool_input: { file_path: `../${other}`, old_string: "one", new_string: "one more" },
    }
    const pre = hookOutputSchema.parse(await editGate.run(input)).hookSpecificOutput
    expect(pre?.permissionDecision).toBe("deny")
    expect(pre?.permissionDecisionReason).toContain(guide)
    const post = hookOutputSchema.parse(
      await evaluatePosttooluseMemorySize(input)
    ).hookSpecificOutput
    expect(post?.additionalContext).toContain(guide)
    expect(post?.additionalContext).not.toContain(alias)
  }
)

test("a fresh guide cannot hide oversized project notes", async () => {
  const { root, scope, stop } = await fixture()
  await Bun.write(join(scope, "AGENTS.md"), "fresh")
  const note = join(root, ".swiz/memory/retained.md")
  await oldGuide(note)
  expect(stopHookOutputSchema.parse(await evaluateStopMemorySize(stop)).reason).toContain(note)
})

test("an unsafe guide stops lookup without reading its destination or an ancestor", async () => {
  const { root, scope, cwd, stop, push } = await fixture()
  await oldGuide(join(root, "AGENTS.md"))
  await symlink("../AGENTS.md", join(scope, "CLAUDE.md"))
  await expect(resolveProjectMemory(cwd)).rejects.toThrow("CLAUDE.md")
  expect((await push())?.permissionDecisionReason).toContain("Unsafe guide")
  expect(stopHookOutputSchema.parse(await evaluateStopMemorySize(stop)).reason).toContain(
    "Unsafe guide"
  )
})

test("a multi-file patch checks a linked pair once and still requires update-memory", async () => {
  const { cwd } = await fixture()
  const guide = join(cwd, "AGENTS.md")
  await oldGuide(guide)
  await symlink("AGENTS.md", join(cwd, "CLAUDE.md"))
  const transcript = join(cwd, "session.jsonl")
  await Bun.write(transcript, "{}\n")
  const input = {
    cwd,
    tool_name: "apply_patch",
    transcript_path: transcript,
    tool_input: {
      patch:
        "*** Begin Patch\n*** Update File: CLAUDE.md\n*** Update File: AGENTS.md\n*** End Patch",
    },
  }
  const pre = hookOutputSchema.parse(await evaluateClaudeMdUpdateMemoryGate(input, () => true))
  expect(pre.hookSpecificOutput?.permissionDecision).toBe("deny")
  const post = hookOutputSchema.parse(await evaluatePosttooluseMemorySize(input))
  expect(post.hookSpecificOutput?.additionalContext?.split(guide)).toHaveLength(2)
})

test("an explicit write checks the named guide and ignores filename suffix lookalikes", async () => {
  const { cwd } = await fixture()
  const write = (path: string) =>
    editGate.run({
      cwd,
      tool_name: "Write",
      tool_input: { file_path: path, content: "one two three four" },
    })
  const result = hookOutputSchema.parse(await write("AGENTS.md"))
  expect(result.hookSpecificOutput?.permissionDecisionReason).toContain(join(cwd, "AGENTS.md"))
  expect(await write("notes-AGENTS.md")).toEqual({})
  expect(await write("NOT-CLAUDE.md")).toEqual({})
  expect(await Bun.file(join(cwd, "AGENTS.md")).exists()).toBe(false)
})

test("strict memory checks report a shared guide only once across providers", async () => {
  const { scope, cwd } = await fixture()
  const guide = join(scope, "AGENTS.md")
  await oldGuide(guide)
  await symlink("AGENTS.md", join(scope, "CLAUDE.md"))
  const output = spyOn(console, "log").mockImplementation(() => {})
  const fail = await Promise.resolve(memoryCommand.run(["--strict", "--all", "--dir", cwd])).catch(
    String
  )
  expect(String(fail).split(guide)).toHaveLength(2)
  expect(output.mock.calls.flat().join("\n").split(guide)).toHaveLength(2)
})

test("only the applicable guide or a project note can clear capture by recency", async () => {
  const { cwd, root, scope, stop } = await fixture()
  const guide = join(scope, "AGENTS.md")
  await oldGuide(guide)
  await Bun.write(join(scope, "CLAUDE.md"), "fresh independent sibling")
  await Bun.write(join(root, "AGENTS.md"), "fresh ancestor")
  const transcript_path = join(cwd, "session.jsonl")
  await Bun.write(
    transcript_path,
    JSON.stringify({
      type: "user",
      message: {
        content:
          "Stop hook feedback: record a DO or DON'T rule that proactively builds the required steps into your standard development workflow.",
      },
    })
  )
  const input = { ...stop, transcript_path, tool_name: "Edit", tool_input: { file_path: "app.ts" } }
  const { hookSpecificOutput } = hookOutputSchema.parse(
    await evaluatePretooluseUpdateMemoryEnforcement(input)
  )
  expect(hookSpecificOutput?.permissionDecision).toBe("deny")
  expect(hookSpecificOutput?.permissionDecisionReason).toContain(guide)
  await Bun.write(guide, "confirmed directive")
  expect(await evaluatePretooluseUpdateMemoryEnforcement(input)).toEqual({})
  await oldGuide(guide)
  await Bun.write(join(root, ".swiz/memory/topic.md"), "retained context")
  expect(await evaluatePretooluseUpdateMemoryEnforcement(input)).toEqual({})
})
