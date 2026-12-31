import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"

// Subprocess tests need extra headroom under concurrent test suite load
setDefaultTimeout(30_000)

import { join } from "node:path"
import { withGitClient } from "../src/git/client.ts"
import { MockGitClient } from "../src/git/mock-client.ts"
import { getSessionTasksDir } from "../src/tasks/task-recovery.ts"
import {
  createEnforcementProjectDir as createEnforcementFixture,
  type HookResult,
  runHookInProcess,
  useTempDir,
} from "../src/utils/test-utils.ts"

const HOOK = "hooks/pretooluse-update-memory-enforcement.ts"
const REMINDER_FRAGMENT =
  "record a DO or DON'T rule that proactively builds the required steps into your standard development workflow."
const SELF_SENTINEL = "MEMORY CAPTURE ENFORCEMENT"

const { create: createTempDir } = useTempDir("swiz-update-memory-")
const repositories = new Set<string>()

async function createEnforcementProjectDir(makeDir: () => Promise<string>): Promise<string> {
  const dir = await withGitClient(new MockGitClient(() => ""), () =>
    createEnforcementFixture(makeDir)
  )
  await mkdir(join(dir, ".git"))
  await Bun.write(join(dir, ".skills/update-memory/SKILL.md"), "# Update memory\nRecord a rule.\n")
  repositories.add(dir)
  return dir
}

async function createTranscript(dir: string, lines: unknown[]): Promise<string> {
  const path = join(dir, "transcript.jsonl")
  await writeFile(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`)
  return path
}

/**
 * The skill file the hook resolves for an enforcement project. Hooks run under an isolated
 * HOME (#924), so they find this project copy. Resolving in the test process could instead
 * return the developer's global skill, a path the hook never accepts.
 */
function projectSkillPath(dir: string): string {
  return join(dir, ".skills/update-memory/SKILL.md")
}

async function runHook(
  stdinPayload: Record<string, any>,
  extraEnv?: Record<string, string>
): Promise<HookResult> {
  const git = new MockGitClient(() =>
    repositories.has(stdinPayload.cwd) ? ".git\n" : { exitCode: 1 }
  )
  return await withGitClient(git, () => runHookInProcess(HOOK, stdinPayload, { env: extraEnv }))
}

function hookFeedback(text: string): Record<string, any> {
  return {
    type: "user",
    message: {
      content: `Stop hook feedback: ${text}`,
    },
  }
}

function toolUse(name: string, input: Record<string, any>): Record<string, any>[] {
  const id = crypto.randomUUID()
  return [
    {
      timestamp: new Date().toISOString(),
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id, name, input }],
      },
    },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: "Success" }] },
    },
  ]
}

describe("pretooluse-update-memory-enforcement", () => {
  test.each([
    "README.md",
    "../external.md",
    "/Users/test/.codex/memories/extensions/ad_hoc/notes/update.md",
  ])("does not credit an unrelated or external Markdown write: %s", async (path) => {
    const dir = await createEnforcementProjectDir(createTempDir)
    const transcript = await createTranscript(dir, [
      hookFeedback(REMINDER_FRAGMENT),
      ...toolUse("Read", { file_path: projectSkillPath(dir) }),
      ...toolUse("Write", { file_path: path, content: "CLAUDE.md" }),
    ])
    const result = await runHook({
      cwd: dir,
      transcript_path: transcript,
      tool_name: "Edit",
      tool_input: { file_path: "src/app.ts", new_string: "x" },
    })
    expect(result.json?.hookSpecificOutput?.permissionDecision).toBe("deny")
  })

  test.each(["CLAUDE.md", ".swiz/memory/lesson.md"])(
    "credits repository memory: %s",
    async (path) => {
      const dir = await createEnforcementProjectDir(createTempDir)
      const transcript = await createTranscript(dir, [
        hookFeedback(REMINDER_FRAGMENT),
        ...toolUse("Read", { file_path: projectSkillPath(dir) }),
        ...toolUse("Write", { file_path: path, content: "DO: verify before delivery." }),
      ])
      const result = await runHook({
        cwd: dir,
        transcript_path: transcript,
        tool_name: "Edit",
        tool_input: { file_path: "src/app.ts", new_string: "x" },
      })
      expect(result.stdout).toBe("")
    }
  )

  test("does not use external memory mtime as completion evidence", async () => {
    const dir = await createEnforcementProjectDir(createTempDir)
    const home = await createTempDir()
    await Bun.write(join(home, ".claude/MEMORY.md"), "Recent external memory")
    const transcript = await createTranscript(dir, [hookFeedback(REMINDER_FRAGMENT)])
    const result = await runHook(
      {
        cwd: dir,
        transcript_path: transcript,
        tool_name: "Edit",
        tool_input: { file_path: "src/app.ts" },
      },
      { HOME: home }
    )
    expect(result.json?.hookSpecificOutput?.permissionDecision).toBe("deny")
  })

  test("permits host-owned Codex memory writes without crediting project completion", async () => {
    const dir = await createEnforcementProjectDir(createTempDir)
    const transcript = await createTranscript(dir, [hookFeedback(REMINDER_FRAGMENT)])
    const result = await runHook({
      cwd: dir,
      transcript_path: transcript,
      tool_name: "Write",
      tool_input: {
        file_path: "/Users/test/.codex/memories/extensions/ad_hoc/notes/update.md",
        content: "Host-owned",
      },
    })
    expect(result.stdout).toBe("")
  })

  test("denies normal work until the update-memory skill is read", async () => {
    // createEnforcementProjectDir(createTempDir) gives a git repo + CLAUDE.md with an old mtime so the
    // cooldown does not fire and enforcement runs as expected.
    const dir = await createEnforcementProjectDir(createTempDir)
    const transcript = await createTranscript(dir, [
      hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
    ])

    const result = await runHook({
      cwd: dir,
      tool_name: "Edit",
      tool_input: { file_path: "src/app.ts", new_string: "export const x = 1\n" },
      transcript_path: transcript,
    })

    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any>
    expect(hso?.permissionDecision).toBe("deny")
    expect(String(hso?.permissionDecisionReason)).toContain(SELF_SENTINEL)
    expect(String(hso?.permissionDecisionReason)).toContain("the /update-memory skill")
  })

  test.each(["complete", "before reminder", "missing write"])(
    "typed /update-memory after a reminder: %s",
    async (evidence) => {
      const dir = await createEnforcementProjectDir(createTempDir)
      const command = {
        type: "user",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "<command-name>/update-memory</command-name>" },
      }
      const reminder = hookFeedback(REMINDER_FRAGMENT)
      const transcript = await createTranscript(dir, [
        ...(evidence === "before reminder" ? [command, reminder] : [reminder, command]),
        ...(evidence === "missing write" ? [] : toolUse("Write", { file_path: "CLAUDE.md" })),
      ])
      const result = await runHook({
        cwd: dir,
        transcript_path: transcript,
        tool_name: "Edit",
        tool_input: { file_path: "src/app.ts" },
      })
      if (evidence === "complete") expect(result.stdout).toBe("")
      else expect(result.json?.hookSpecificOutput?.permissionDecision).toBe("deny")
    }
  )

  test("allows reading the update-memory skill after the reminder", async () => {
    const dir = await createTempDir()
    const transcript = await createTranscript(dir, [
      hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
    ])

    const result = await runHook({
      tool_name: "Bash",
      tool_input: {
        command: "sed -n '1,200p' /Users/test/.codex/skills/update-memory/SKILL.md",
      },
      transcript_path: transcript,
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("")
  })

  test.each([true, false])(
    "a later markdown write requires the recorded skill read: %s",
    async (hasRead) => {
      const dir = await createEnforcementProjectDir(createTempDir)
      const transcript = await createTranscript(dir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
        // A first memory write is allowed before the skill read (same-turn escape).
        // Once it is recorded, another write must not bypass the missing read.
        ...toolUse("Write", {
          file_path: "CLAUDE.md",
          content: "DO: update memory immediately.\n",
        }),
        ...(hasRead ? toolUse("Read", { file_path: projectSkillPath(dir) }) : []),
      ])

      const result = await runHook({
        cwd: dir,
        tool_name: "Edit",
        tool_input: { file_path: "CLAUDE.md", new_string: "DO: update memory immediately.\n" },
        transcript_path: transcript,
      })

      expect(result.exitCode).toBe(0)
      if (hasRead) expect(result.stdout).toBe("")
      else expect(result.json?.hookSpecificOutput?.permissionDecision).toBe("deny")
    }
  )

  test.each(["complete", "missing read", "missing write"])(
    "normal work after reminder: %s",
    async (evidence) => {
      const dir = await createEnforcementProjectDir(createTempDir)
      const transcript = await createTranscript(dir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
        ...(evidence !== "missing read"
          ? toolUse("Read", { file_path: projectSkillPath(dir) })
          : []),
        ...(evidence !== "missing write"
          ? toolUse("Write", {
              file_path: "CLAUDE.md",
              content: "DO: update memory immediately.\n",
            })
          : []),
      ])

      const result = await runHook({
        cwd: dir,
        tool_name: "Edit",
        tool_input: { file_path: "src/app.ts", new_string: "export const y = 2\n" },
        transcript_path: transcript,
      })

      expect(result.exitCode).toBe(0)
      if (evidence === "complete") expect(result.stdout).toBe("")
      else expect(result.json?.hookSpecificOutput?.permissionDecision).toBe("deny")
    }
  )

  test("ignores later plain transcript mentions of the reminder fragment after the hook was satisfied", async () => {
    const dir = await createEnforcementProjectDir(createTempDir)
    const transcript = await createTranscript(dir, [
      hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
      ...toolUse("Read", { file_path: projectSkillPath(dir) }),
      ...toolUse("Write", {
        file_path: "CLAUDE.md",
        content: "DO: update memory immediately.\n",
      }),
      {
        type: "user",
        message: {
          content: `Investigate the earlier reminder phrase "${REMINDER_FRAGMENT}" without re-triggering it.`,
        },
      },
    ])

    const result = await runHook({
      cwd: dir,
      tool_name: "Edit",
      tool_input: { file_path: "src/app.ts", new_string: "export const quoted = true\n" },
      transcript_path: transcript,
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("")
  })

  test("ignores plain user mentions of the reminder fragment when no hook feedback triggered it", async () => {
    const dir = await createEnforcementProjectDir(createTempDir)
    const transcript = await createTranscript(dir, [
      {
        type: "user",
        message: {
          content: `Fix the transcript matcher for "${REMINDER_FRAGMENT}" without blocking normal work.`,
        },
      },
    ])

    const result = await runHook({
      cwd: dir,
      tool_name: "Edit",
      tool_input: { file_path: "src/app.ts", new_string: "export const plain = true\n" },
      transcript_path: transcript,
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("")
  })

  test.each([true, false])(
    "allows the first markdown write with skill read recorded: %s",
    async (hasRead) => {
      // Reproduces the deadlock: skill Read and Edit happen in the same response turn,
      // so the transcript hasn't captured the skill Read yet when the Edit hook fires.
      const dir = await createEnforcementProjectDir(createTempDir)
      const transcript = await createTranscript(dir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
        // Skill read is absent — simulating the same-turn case where the transcript
        // hasn't been written yet for the current assistant turn.
        ...(hasRead ? toolUse("Read", { file_path: projectSkillPath(dir) }) : []),
      ])

      const result = await runHook({
        cwd: dir,
        tool_name: "Edit",
        tool_input: { file_path: "CLAUDE.md", new_string: "DO: update memory immediately.\n" },
        transcript_path: transcript,
      })

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe("")

      const control = await runHook({
        cwd: dir,
        tool_name: "Edit",
        tool_input: { file_path: "src/app.ts", new_string: "export const x = 1\n" },
        transcript_path: transcript,
      })
      expect(control.json?.hookSpecificOutput?.permissionDecision).toBe("deny")
    }
  )

  test.each(["complete", "missing read", "missing write"])(
    "ignores its own prior denials with evidence: %s",
    async (evidence) => {
      const dir = await createEnforcementProjectDir(createTempDir)
      const transcript = await createTranscript(dir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
        ...(evidence !== "missing read"
          ? toolUse("Read", { file_path: projectSkillPath(dir) })
          : []),
        ...(evidence !== "missing write"
          ? toolUse("Write", {
              file_path: "CLAUDE.md",
              content: "DO: record the rule before continuing.\n",
            })
          : []),
        hookFeedback(
          `${SELF_SENTINEL}: still pending. Use the /update-memory skill to ${REMINDER_FRAGMENT}`
        ),
      ])

      const result = await runHook({
        cwd: dir,
        tool_name: "Edit",
        tool_input: {
          file_path: "src/app.ts",
          new_string: "export const continued = true\n",
        },
        transcript_path: transcript,
      })

      expect(result.exitCode).toBe(0)
      if (evidence === "complete") expect(result.stdout).toBe("")
      else expect(result.json?.hookSpecificOutput?.permissionDecision).toBe("deny")
    }
  )

  test("skips enforcement when context compaction occurred after the trigger (issue #22)", async () => {
    // Regression test for: memory gate fires in resumed session even though
    // compliance evidence was in the archived pre-compaction window.
    // The post-compaction marker injected by sessionstart-compact-context.ts
    // must cause the gate to skip — the agent cannot re-satisfy a pre-compact gate.
    const dir = await createTempDir()
    const POST_COMPACT_MARKER = "Post-compaction context"
    const transcript = await createTranscript(dir, [
      hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
      // Compaction happened — compliance evidence is now in archived window
      { type: "system", content: `${POST_COMPACT_MARKER}: Use rg instead of grep. ...` },
      // No skill read, no markdown write visible post-compaction
    ])

    const result = await runHook({
      cwd: dir,
      tool_name: "Bash",
      tool_input: { command: "git commit -m 'wip'" },
      transcript_path: transcript,
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("") // allowed — compaction cleared the gate
  })

  test("still enforces when compaction occurred BEFORE the trigger (new post-compact trigger)", async () => {
    // Compaction happened, THEN a new stop hook fired with a fresh REMINDER_FRAGMENT.
    // The gate should still enforce — this is a new, genuine trigger.
    const dir = await createEnforcementProjectDir(createTempDir)
    const POST_COMPACT_MARKER = "Post-compaction context"
    const transcript = await createTranscript(dir, [
      // Compaction happened first
      { type: "system", content: `${POST_COMPACT_MARKER}: Use rg instead of grep. ...` },
      // Then a new stop hook fired with a fresh trigger
      hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
      // No compliance evidence
    ])

    const result = await runHook({
      cwd: dir,
      tool_name: "Edit",
      tool_input: { file_path: "src/app.ts", new_string: "export const a = 1\n" },
      transcript_path: transcript,
    })

    expect(result.exitCode).toBe(0)
    const hso = result.json?.hookSpecificOutput as Record<string, any>
    expect(hso?.permissionDecision).toBe("deny") // new post-compact trigger must enforce
  })

  test("skips enforcement when a CLAUDE.md in cwd was modified within the cooldown window", async () => {
    const dir = await createTempDir()
    // Write a fresh CLAUDE.md into the temp dir — mtime will be "now"
    const { writeFile } = await import("node:fs/promises")
    await writeFile(`${dir}/CLAUDE.md`, "DO: update memory immediately.\n")

    const transcript = await createTranscript(dir, [
      hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
      // No skill read, no markdown write in transcript — but cooldown should bypass
    ])

    const result = await runHook({
      cwd: dir,
      tool_name: "Edit",
      tool_input: { file_path: "src/app.ts", new_string: "export const z = 3\n" },
      transcript_path: transcript,
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("") // allowed — cooldown active
  })

  describe("in-progress task exemption", () => {
    test("skips enforcement when session has an in_progress task", async () => {
      const dir = await createEnforcementProjectDir(createTempDir)
      const fakeHome = await createTempDir()
      const sessionId = `test-session-${Date.now()}`
      const tasksDir = getSessionTasksDir(sessionId, fakeHome)
      if (!tasksDir) throw new Error("Failed to resolve session tasks directory")
      await Bun.write(
        join(tasksDir, "task-1.json"),
        JSON.stringify({ id: "1", status: "in_progress", subject: "Implement fix" })
      )

      const transcript = await createTranscript(dir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
        // No compliance evidence — but exemption should skip enforcement
      ])

      const result = await runHook(
        {
          cwd: dir,
          tool_name: "Edit",
          tool_input: { file_path: "src/app.ts", new_string: "export const x = 1\n" },
          transcript_path: transcript,
          session_id: sessionId,
        },
        { HOME: fakeHome }
      )

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe("") // skipped — active task in progress
    })

    test("enforces when session has only completed tasks (no in_progress)", async () => {
      const dir = await createEnforcementProjectDir(createTempDir)
      const fakeHome = await createTempDir()
      const sessionId = `test-session-${Date.now()}`
      const tasksDir = getSessionTasksDir(sessionId, fakeHome)
      if (!tasksDir) throw new Error("Failed to resolve session tasks directory")
      await Bun.write(
        join(tasksDir, "task-1.json"),
        JSON.stringify({ id: "1", status: "completed", subject: "Done task" })
      )

      const transcript = await createTranscript(dir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
      ])

      const result = await runHook(
        {
          cwd: dir,
          tool_name: "Edit",
          tool_input: { file_path: "src/app.ts", new_string: "export const x = 1\n" },
          transcript_path: transcript,
          session_id: sessionId,
        },
        { HOME: fakeHome }
      )

      expect(result.exitCode).toBe(0)
      const hso = result.json?.hookSpecificOutput as Record<string, any>
      expect(hso?.permissionDecision).toBe("deny") // enforcement active — no in_progress tasks
    })

    test("enforces when session has no task files", async () => {
      const dir = await createEnforcementProjectDir(createTempDir)
      const fakeHome = await createTempDir()
      const sessionId = `test-session-${Date.now()}`
      // No tasks directory created for this session

      const transcript = await createTranscript(dir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
      ])

      const result = await runHook(
        {
          cwd: dir,
          tool_name: "Edit",
          tool_input: { file_path: "src/app.ts", new_string: "export const x = 1\n" },
          transcript_path: transcript,
          session_id: sessionId,
        },
        { HOME: fakeHome }
      )

      expect(result.exitCode).toBe(0)
      const hso = result.json?.hookSpecificOutput as Record<string, any>
      expect(hso?.permissionDecision).toBe("deny") // enforcement active — no task directory
    })

    test("skips enforcement when one task is in_progress and another is completed", async () => {
      const dir = await createEnforcementProjectDir(createTempDir)
      const fakeHome = await createTempDir()
      const sessionId = `test-session-${Date.now()}`
      const tasksDir = getSessionTasksDir(sessionId, fakeHome)
      if (!tasksDir) throw new Error("Failed to resolve session tasks directory")
      await Bun.write(
        join(tasksDir, "task-1.json"),
        JSON.stringify({ id: "1", status: "completed", subject: "Done task" })
      )
      await Bun.write(
        join(tasksDir, "task-2.json"),
        JSON.stringify({ id: "2", status: "in_progress", subject: "Active work" })
      )

      const transcript = await createTranscript(dir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
      ])

      const result = await runHook(
        {
          cwd: dir,
          tool_name: "Bash",
          tool_input: { command: "git diff" },
          transcript_path: transcript,
          session_id: sessionId,
        },
        { HOME: fakeHome }
      )

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe("") // skipped — still has active task
    })
  })

  describe("auto-memory path exemption", () => {
    test("allows Write to auto-memory path even when enforcement is active", async () => {
      const dir = await createEnforcementProjectDir(createTempDir)
      const transcript = await createTranscript(dir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
        // No skill read, no markdown write — enforcement should be active
      ])

      const result = await runHook({
        cwd: dir,
        tool_name: "Write",
        tool_input: {
          file_path: `/Users/test/.claude/projects/test-proj/memory/feedback-lesson.md`,
          content:
            "---\nname: feedback-lesson\ndescription: Test\nmetadata:\n  type: feedback\n---\nLesson body.",
        },
        transcript_path: transcript,
      })

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe("") // exempted — auto-memory write passes through
    })

    test("allows Write to auto-memory path when markdownWriteComplete is already true", async () => {
      const dir = await createEnforcementProjectDir(createTempDir)
      const transcript = await createTranscript(dir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
        // Previous markdown write satisfies step 2 but skill not yet read
        ...toolUse("Write", { file_path: "CLAUDE.md", content: "DO: something.\n" }),
      ])

      const result = await runHook({
        cwd: dir,
        tool_name: "Write",
        tool_input: {
          file_path: `/Users/test/.claude/projects/test-proj/memory/user-role.md`,
          content: "---\nname: user-role\nmetadata:\n  type: user\n---\nUser is a developer.",
        },
        transcript_path: transcript,
      })

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe("") // exempted — not blocked by "skill not read" gate
    })

    test("auto-memory write does not satisfy markdownWriteComplete (normal writes still blocked)", async () => {
      const dir = await createEnforcementProjectDir(createTempDir)
      const transcript = await createTranscript(dir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
        // Auto-memory write in transcript — should NOT satisfy markdownWriteComplete
        ...toolUse("Write", {
          file_path: `/Users/test/.claude/projects/test-proj/memory/feedback.md`,
          content: "---\nname: feedback\nmetadata:\n  type: feedback\n---\nSome lesson.",
        }),
      ])

      const result = await runHook({
        cwd: dir,
        tool_name: "Edit",
        tool_input: { file_path: "src/app.ts", new_string: "export const x = 1\n" },
        transcript_path: transcript,
      })

      expect(result.exitCode).toBe(0)
      const hso = result.json?.hookSpecificOutput as Record<string, any>
      expect(hso?.permissionDecision).toBe("deny") // still blocked — auto-memory didn't satisfy enforcement
      expect(String(hso?.permissionDecisionReason)).toContain("the /update-memory skill")
    })
  })

  describe("git repo + CLAUDE.md guard", () => {
    test("skips enforcement when cwd is not a git repo", async () => {
      const nonGitDir = await createTempDir()
      const transcript = await createTranscript(nonGitDir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
      ])

      // cwd is not a git repo — enforcement must be skipped entirely
      const result = await runHook({
        cwd: nonGitDir,
        tool_name: "Edit",
        tool_input: { file_path: "src/app.ts", new_string: "export const x = 1\n" },
        transcript_path: transcript,
      })

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe("") // skipped — not a git repo
    })

    test("skips enforcement when cwd is a git repo but has no CLAUDE.md in the tree", async () => {
      const repoDir = await createTempDir()
      repositories.add(repoDir)

      const transcript = await createTranscript(repoDir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
      ])

      const result = await runHook({
        cwd: repoDir,
        tool_name: "Edit",
        tool_input: { file_path: "src/app.ts", new_string: "export const x = 1\n" },
        transcript_path: transcript,
      })

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe("") // skipped — no CLAUDE.md
    })

    test("enforces when cwd is a git repo with CLAUDE.md present", async () => {
      // createEnforcementProjectDir(createTempDir) gives git repo + CLAUDE.md with old mtime (cooldown inactive)
      const repoDir = await createEnforcementProjectDir(createTempDir)

      const transcript = await createTranscript(repoDir, [
        hookFeedback(`Use the /update-memory skill to ${REMINDER_FRAGMENT}`),
      ])

      const result = await runHook({
        cwd: repoDir,
        tool_name: "Edit",
        tool_input: { file_path: "src/app.ts", new_string: "export const x = 1\n" },
        transcript_path: transcript,
      })

      expect(result.exitCode).toBe(0)
      const hso = result.json?.hookSpecificOutput as Record<string, any>
      expect(hso?.permissionDecision).toBe("deny") // enforcement active
    })
  })
})
