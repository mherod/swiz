import { describe, expect, test } from "bun:test"
import { mkdir, unlink, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { hookCooldownPath } from "../dispatch/filters.ts"
import { bundledHookManifest, hookIdentifier } from "../manifest.ts"
import { getSessionTasksDir } from "../tasks/task-recovery.ts"
import { neutralAgentEnv, useTempDir } from "../utils/test-utils.ts"

// PROCESS_CONTRACT_TEST: verifies stdin-to-stdout hook envelopes through the public dispatch CLI.
interface DispatchResult {
  stdout: string
  stderr: string
  exitCode: number | null
  parsed: Record<string, any> | null
}

const _tmp = useTempDir()
const INDEX_PATH = join(import.meta.dir, "../../index.ts")
let dispatchQueue: Promise<void> = Promise.resolve()

async function runDispatchSerialized<T>(run: () => Promise<T>): Promise<T> {
  const previous = dispatchQueue
  let release = (): void => {}
  dispatchQueue = new Promise<void>((resolve) => {
    release = resolve
  })

  await previous
  try {
    return await run()
  } finally {
    release()
  }
}

/** Create a git repo + old-mtime CLAUDE.md so enforcement hooks fire without cooldown bypass. */
async function createProjectDir(): Promise<string> {
  const dir = await _tmp.create("swiz-dispatch-project-")
  Bun.spawnSync(["git", "init"], { cwd: dir, stdout: "pipe", stderr: "pipe" })
  const claudeMd = join(dir, "CLAUDE.md")
  await writeFile(claudeMd, "# Guide\n")
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await utimes(claudeMd, twoHoursAgo, twoHoursAgo)
  return dir
}

function runGit(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString().trim()}`)
  }
}

async function dispatch({
  event,
  hookEventName,
  payload,
  homeDir,
}: {
  event: string
  hookEventName: string
  payload: Record<string, any>
  homeDir: string
}): Promise<DispatchResult> {
  return await runDispatchSerialized(async () => {
    const proc = Bun.spawn(["bun", "run", INDEX_PATH, "dispatch", event, hookEventName], {
      cwd: typeof payload.cwd === "string" ? payload.cwd : homeDir,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: neutralAgentEnv({
        SWIZ_DIRECT: "1",
        HOME: homeDir,
        // Prevent stop-auto-continue from waiting on live AI backends in format tests.
        AI_TEST_NO_BACKEND: "1",
        // Give hooks extra time in CI where bun cold-compiles TypeScript on first invocation.
        SWIZ_TEST_HOOK_TIMEOUT_SEC: "20",
        // Skip daemon routing — these are format contract tests, not daemon integration tests.
        SWIZ_NO_DAEMON: "1",
        // Format tests only inspect stdout shape; skip shared capture files under concurrent load.
        SWIZ_CAPTURE_INCOMING: "0",
      }),
    })

    await proc.stdin.write(JSON.stringify(payload))
    await proc.stdin.end()

    const [stdoutText, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited
    const stdout = stdoutText.trim()

    let parsed: Record<string, any> | null = null
    if (stdout) {
      try {
        parsed = JSON.parse(stdout) as Record<string, any>
      } catch {
        parsed = null
      }
    }

    return { stdout, stderr, exitCode: proc.exitCode, parsed }
  })
}

async function writeTask(
  homeDir: string,
  sessionId: string,
  status: "pending" | "in_progress" | "completed" | "cancelled"
): Promise<void> {
  const tasksDir = getSessionTasksDir(sessionId, homeDir)
  if (!tasksDir) throw new Error("Failed to resolve session tasks directory")
  await mkdir(tasksDir, { recursive: true })
  await writeFile(
    join(tasksDir, "1.json"),
    JSON.stringify(
      {
        id: "1",
        subject: "Dispatch contract task",
        description: "Task for dispatch contract tests",
        status,
        blocks: [],
        blockedBy: [],
      },
      null,
      2
    )
  )
}

async function configureStopFormatHooks(homeDir: string): Promise<void> {
  const { getSwizSettingsPath, invalidateSettingsCache, readSwizSettings, writeSwizSettings } =
    await import("../settings.ts")
  const defaults = await readSwizSettings({ home: homeDir })
  /** Exercise the real Stop envelope with the git guard, excluding unrelated Stop checks. */
  const disabledHooks = bundledHookManifest
    .filter((group) => group.event === "stop")
    .flatMap((group) => group.hooks.map(hookIdentifier))
    .filter((name) => name !== "stop-git-status.ts")
  await writeSwizSettings({ ...defaults, autoContinue: true, disabledHooks }, { home: homeDir })
  const settingsPath = getSwizSettingsPath(homeDir)
  if (settingsPath) invalidateSettingsCache(settingsPath)
}

describe("dispatch output formats", () => {
  test("preToolUse deny uses hookSpecificOutput.permissionDecision", async () => {
    const homeDir = await _tmp.create("swiz-dispatch-home-")
    // createProjectDir() ensures the cwd is a git repo with CLAUDE.md so enforcement hooks
    // apply (the guard added in issue #28 skips enforcement in non-project directories).
    const cwd = await createProjectDir()
    // Clear any cooldown sentinel left by a prior concurrent test run so require-tasks fires.
    const cooldownFile = hookCooldownPath("pretooluse-require-tasks.ts", cwd)
    await unlink(cooldownFile).catch(() => {})
    const result = await dispatch({
      event: "preToolUse",
      hookEventName: "PreToolUse",
      payload: {
        tool_name: "Bash",
        tool_input: { command: "echo hi" },
        session_id: "session-deny",
        cwd,
      },
      homeDir,
    })

    expect(result.exitCode).toBe(0)
    expect(result.parsed).not.toBeNull()

    const hso = result.parsed!.hookSpecificOutput as Record<string, any>
    expect(hso.hookEventName).toBe("PreToolUse")
    expect(hso.permissionDecision).toBe("deny")
    expect(typeof hso.permissionDecisionReason).toBe("string")
  }, 60_000)

  // #963: advice (here banned-commands' "use rg" warning, an allow reason) must not approve the
  // call — Claude Code reads permissionDecision "allow" as "skip the permission prompt".
  test("preToolUse advice carries no permission decision for any agent", async () => {
    const homeDir = await _tmp.create("swiz-dispatch-home-")
    const cwd = await _tmp.create("swiz-dispatch-cwd-")
    runGit(cwd, ["init"])
    const sessionId = "session-allow"
    await writeTask(homeDir, sessionId, "pending")

    const run = (extra: Record<string, any> = {}) =>
      dispatch({
        event: "preToolUse",
        hookEventName: "PreToolUse",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "grep -r TODO src/" },
          session_id: sessionId,
          cwd,
          ...extra,
        },
        homeDir,
      })

    const claude = await run()
    expect(claude.exitCode).toBe(0)
    const claudeHso = claude.parsed?.hookSpecificOutput as Record<string, any> | undefined
    expect(claudeHso?.permissionDecision).toBeUndefined()
    // Claude shows an allow reason to neither Claude nor the transcript; it is not upgraded to context.
    expect(claudeHso?.permissionDecisionReason).toBeUndefined()
    expect(JSON.stringify(claude.parsed ?? {})).not.toContain("ripgrep")

    // Control: Codex receives the warning as model context without approving the command.
    const codex = await run({ _env: { CODEX_THREAD_ID: "dispatch-formats-advice" } })
    expect(codex.exitCode).toBe(0)
    expect(codex.parsed?.hookSpecificOutput?.permissionDecision).toBeUndefined()
    expect(String(codex.parsed?.hookSpecificOutput?.additionalContext ?? "")).toContain("ripgrep")
  }, 60_000)

  test("stop block uses top-level decision + reason", async () => {
    const homeDir = await _tmp.create("swiz-dispatch-home-")
    await configureStopFormatHooks(homeDir)
    const repoDir = await _tmp.create("swiz-dispatch-repo-")
    const transcriptPath = join(repoDir, "transcript.jsonl")
    await writeFile(
      transcriptPath,
      `${JSON.stringify({ type: "user", message: { content: "done?" } })}\n`
    )

    runGit(repoDir, ["init"])
    runGit(repoDir, ["config", "user.email", "swiz-tests@example.com"])
    runGit(repoDir, ["config", "user.name", "Swiz Tests"])
    await writeFile(join(repoDir, "app.ts"), "export const value = 1;\n")
    runGit(repoDir, ["add", "app.ts"])
    runGit(repoDir, ["commit", "-m", "test: init"])
    await writeFile(join(repoDir, "app.ts"), "export const value = 2;\n")

    const result = await dispatch({
      event: "stop",
      hookEventName: "Stop",
      payload: {
        session_id: "session-stop",
        transcript_path: transcriptPath,
        cwd: repoDir,
        stop_hook_active: false,
      },
      homeDir,
    })

    expect(result.exitCode).toBe(0)
    expect(result.parsed).not.toBeNull()
    expect(result.parsed!.decision).toBe("block")
    expect(typeof result.parsed!.reason).toBe("string")
    expect(result.parsed!.reason as string).toContain("Uncommitted changes detected")
  }, 60_000)

  test("sessionStart context uses hookSpecificOutput.additionalContext", async () => {
    const homeDir = await _tmp.create("swiz-dispatch-home-")
    const cwd = await _tmp.create("swiz-dispatch-cwd-")
    runGit(cwd, ["init"])
    const result = await dispatch({
      event: "sessionStart",
      hookEventName: "SessionStart",
      payload: {
        session_id: "session-start",
        cwd,
        trigger: "compact",
        matcher: "compact",
      },
      homeDir,
    })

    expect(result.exitCode).toBe(0)
    expect(result.parsed).not.toBeNull()

    const hso = result.parsed!.hookSpecificOutput as Record<string, any>
    expect(hso.hookEventName).toBe("SessionStart")
    expect(typeof hso.additionalContext).toBe("string")
    expect(hso.additionalContext as string).toContain("Post-compaction context")
  }, 60_000)

  test("userPromptSubmit context uses hookSpecificOutput.additionalContext", async () => {
    const homeDir = await _tmp.create("swiz-dispatch-home-")
    const cwd = await _tmp.create("swiz-dispatch-cwd-")
    runGit(cwd, ["init"])
    const result = await dispatch({
      event: "userPromptSubmit",
      hookEventName: "UserPromptSubmit",
      payload: {
        session_id: "session-user-prompt",
        cwd,
        prompt: "continue",
      },
      homeDir,
    })

    expect(result.exitCode).toBe(0)
    expect(result.parsed).not.toBeNull()

    const hso = result.parsed!.hookSpecificOutput as Record<string, any>
    expect(hso.hookEventName).toBe("UserPromptSubmit")
    expect(typeof hso.additionalContext).toBe("string")
    expect((hso.additionalContext as string).length).toBeGreaterThan(0)
  }, 60_000)
})
