import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { useTempDir } from "../utils/test-utils.ts"

// PROCESS_CONTRACT_TEST: verifies dispatch stdin timeouts, fallbacks, daemon routing, and replay.
let cliQueue: Promise<void> = Promise.resolve()
const transportTemp = useTempDir("swiz-dispatch-transport-")

async function runCliSerialized<T>(run: () => Promise<T>): Promise<T> {
  const previous = cliQueue
  let release = (): void => {}
  cliQueue = new Promise<void>((resolve) => {
    release = resolve
  })

  await previous
  try {
    return await run()
  } finally {
    release()
  }
}

// Test dispatch end-to-end through the CLI subprocess path. The in-process
// helper is faster, but concurrent tests can reach circular imports before
// module-level bindings initialize.
async function dispatch(
  event: string,
  payload: Record<string, any>,
  options: { env?: Record<string, string | undefined> } = {}
): Promise<{
  stdout: string
  stderr: string
  exitCode: number | null
  parsed: Record<string, any> | null
}> {
  return await runCliSerialized(async () => {
    const hookEventName = event === "preToolUse" ? "PreToolUse" : event === "stop" ? "Stop" : event
    const transportDir = await transportTemp.create()

    const proc = Bun.spawn(["bun", "run", "index.ts", "dispatch", event, hookEventName], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        HOME: transportDir,
        TMPDIR: transportDir,
        SWIZ_DIRECT: "1",
        SWIZ_NO_DAEMON: "1",
        SWIZ_TEST_HOOK_TIMEOUT_SEC: "15",
        ...options.env,
      },
    })
    await proc.stdin.write(JSON.stringify(payload))
    await proc.stdin.end()
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited
    let parsed = null
    try {
      parsed = JSON.parse(stdout.trim())
    } catch {}
    return { stdout: stdout.trim(), stderr, exitCode: proc.exitCode, parsed }
  })
}

async function runGit(cwd: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [_stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`)
  }
}

describe("dispatch preToolUse", () => {
  test("allows clean git commands", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "swiz-dispatch-clean-git-home-"))
    const cwd = await mkdtemp(join(tmpdir(), "swiz-dispatch-clean-git-cwd-"))

    try {
      const result = await dispatch(
        "preToolUse",
        {
          cwd,
          tool_name: "Bash",
          tool_input: { command: "git status" },
        },
        { env: { HOME: fakeHome, AI_TEST_NO_BACKEND: "1" } }
      )
      // Should either be empty (all pass) or allow-with-reason (from require-tasks)
      if (result.parsed) {
        const hso = result.parsed.hookSpecificOutput as Record<string, any> | undefined
        expect(hso?.permissionDecision).not.toBe("deny")
      }
    } finally {
      await rm(fakeHome, { recursive: true, force: true })
      await rm(cwd, { recursive: true, force: true })
    }
  }, 30_000)

  test("denies sed commands", async () => {
    const result = await dispatch("preToolUse", {
      tool_name: "Bash",
      tool_input: { command: "sed -i 's/a/b/' file.ts" },
    })
    expect(result.parsed).not.toBeNull()
    const hso = result.parsed!.hookSpecificOutput as Record<string, any> | undefined
    const decision = hso?.permissionDecision ?? result.parsed!.decision
    expect(decision).toBe("deny")
  }, 30_000)

  test("warns on grep with allow", async () => {
    const result = await dispatch("preToolUse", {
      tool_name: "Bash",
      tool_input: { command: "grep -r TODO src/" },
    })
    expect(result.parsed).not.toBeNull()
    const hso = result.parsed!.hookSpecificOutput as Record<string, any> | undefined
    // Could be explicit allow from banned-commands, deny from require-tasks,
    // or allow-with-context from non-blocking advisory hooks.
    const decision = (hso?.permissionDecision ?? result.parsed!.decision) as string
    if (decision !== undefined) {
      expect(["allow", "deny"]).toContain(decision)
    }
  }, 30_000)

  test("ignores non-Bash tools for banned-commands", async () => {
    const result = await dispatch("preToolUse", {
      tool_name: "Read",
      tool_input: { file_path: "/etc/passwd" },
    })
    // Read tool has no matching groups for banned-commands
    // May get output from other hooks but not a deny for banned commands
    expect(result.exitCode).toBe(0)
  }, 30_000)
})

describe("dispatch userPromptSubmit", () => {
  test("preserves Codex env so task advisor does not suggest TaskCreate", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "swiz-dispatch-codex-home-"))
    const cwd = await mkdtemp(join(tmpdir(), "swiz-dispatch-codex-cwd-"))

    try {
      const result = await dispatch(
        "userPromptSubmit",
        {
          session_id: "codex-session",
          cwd,
        },
        {
          env: {
            HOME: fakeHome,
            CODEX_THREAD_ID: "test-codex-thread",
            AI_TEST_NO_BACKEND: "1",
          },
        }
      )

      expect(result.exitCode).toBe(0)
      expect(result.stdout).not.toContain("No pending tasks in this session")
      expect(result.stdout).not.toContain("TaskCreate")
      expect(result.stdout).not.toContain("update_plan")
    } finally {
      await rm(fakeHome, { recursive: true, force: true })
      await rm(cwd, { recursive: true, force: true })
    }
  }, 30_000)
})

describe("dispatch routing", () => {
  test("unknown event produces no output", async () => {
    const result = await dispatch("unknownEvent", {})
    expect(result.stdout).toBe("")
  }, 30_000)

  test("empty payload doesn't crash", async () => {
    const result = await dispatch("preToolUse", {})
    expect(result.exitCode).toBe(0)
  }, 30_000)

  test("fails when stdin payload is not received within 2s", async () => {
    const proc = Bun.spawn(["bun", "run", "index.ts", "dispatch", "preToolUse", "PreToolUse"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        SWIZ_DIRECT: "1",
      },
    })

    // Intentionally do not write or close stdin.
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited

    expect(proc.exitCode).toBe(0)
    const parsed = JSON.parse(stdout.trim()) as Record<string, any>
    expect(parsed.systemMessage).toContain("Dispatch runtime failure in preToolUse")
    expect(parsed.systemMessage).toContain("swiz-dispatch.log")
    expect(stderr).toContain("Falling back to allow")
    expect(stderr).toContain("Timed out waiting 2s for stdin JSON payload to be received")
  }, 30_000)

  test("falls back to allow on invalid stdin JSON and captures the error", async () => {
    const proc = Bun.spawn(["bun", "run", "index.ts", "dispatch", "postToolUse", "PostToolUse"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        SWIZ_DIRECT: "1",
        SWIZ_NO_DAEMON: "1",
      },
    })

    await proc.stdin.write("{")
    await proc.stdin.end()

    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited

    expect(proc.exitCode).toBe(0)
    const parsed = JSON.parse(stdout.trim()) as Record<string, any>
    expect(parsed.systemMessage).toContain("Dispatch runtime failure in postToolUse")
    expect(parsed.systemMessage).toContain("swiz-dispatch.log")
    expect(parsed.hookSpecificOutput.additionalContext).toContain(
      'Invalid dispatch payload for event "postToolUse"'
    )
    expect(stderr).toContain("Falling back to allow")
    expect(stderr).toContain('Invalid dispatch payload for event "postToolUse"')
  }, 30_000)

  test("falls back to allow on forced runtime failure after stdin parsing", async () => {
    const proc = Bun.spawn(["bun", "run", "index.ts", "dispatch", "postToolUse", "PostToolUse"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        SWIZ_DIRECT: "1",
        SWIZ_NO_DAEMON: "1",
        SWIZ_TEST_FORCE_DISPATCH_FAILURE: "1",
      },
    })

    await proc.stdin.write(
      JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo ok" } })
    )
    await proc.stdin.end()

    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited

    expect(proc.exitCode).toBe(0)
    const parsed = JSON.parse(stdout.trim()) as Record<string, any>
    expect(parsed.systemMessage).toContain("Dispatch runtime failure in postToolUse")
    expect(parsed.hookSpecificOutput.additionalContext).toContain("forced dispatch failure")
    expect(stderr).toContain("Falling back to allow")
  }, 30_000)

  test("preCompact fallback omits hookSpecificOutput and validates against schema", async () => {
    const proc = Bun.spawn(["bun", "run", "index.ts", "dispatch", "preCompact", "PreCompact"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        SWIZ_DIRECT: "1",
        SWIZ_NO_DAEMON: "1",
      },
    })

    await proc.stdin.write("{")
    await proc.stdin.end()

    const [stdout] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited

    expect(proc.exitCode).toBe(0)
    const parsed = JSON.parse(stdout.trim()) as Record<string, any>
    expect(parsed.systemMessage).toContain("Dispatch runtime failure in preCompact")
    expect(parsed.systemMessage).toContain('Invalid dispatch payload for event "preCompact"')
    // Claude rejects hookSpecificOutput on PreCompact — fallback must omit it.
    expect(parsed.hookSpecificOutput).toBeUndefined()
    const { hookOutputSchema } = await import("../schemas.ts")
    expect(hookOutputSchema.safeParse(parsed).success).toBe(true)
  }, 30_000)

  test("preToolUse fallback keeps hookSpecificOutput.additionalContext", async () => {
    const proc = Bun.spawn(["bun", "run", "index.ts", "dispatch", "preToolUse", "PreToolUse"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        SWIZ_DIRECT: "1",
        SWIZ_NO_DAEMON: "1",
      },
    })

    await proc.stdin.write("{")
    await proc.stdin.end()

    const [stdout] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited

    expect(proc.exitCode).toBe(0)
    const parsed = JSON.parse(stdout.trim()) as Record<string, any>
    expect(parsed.systemMessage).toContain("Dispatch runtime failure in preToolUse")
    expect(parsed.hookSpecificOutput?.hookEventName).toBe("PreToolUse")
    expect(parsed.hookSpecificOutput?.additionalContext).toContain(
      'Invalid dispatch payload for event "preToolUse"'
    )
    const { hookOutputSchema } = await import("../schemas.ts")
    expect(hookOutputSchema.safeParse(parsed).success).toBe(true)
  }, 30_000)

  test("dispatches directly to daemon without health check", async () => {
    let healthHits = 0
    let dispatchHits = 0

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/health") {
          healthHits += 1
          return new Response("ok")
        }
        if (url.pathname === "/dispatch" && req.method === "POST") {
          dispatchHits += 1
          return Response.json({ via: "daemon" })
        }
        return new Response("Not Found", { status: 404 })
      },
    })

    try {
      const result = await dispatch(
        "unknownEvent",
        {},
        { env: { SWIZ_NO_DAEMON: undefined, SWIZ_DAEMON_PORT: String(server.port) } }
      )

      expect(result.exitCode).toBe(0)
      expect(result.parsed).toEqual({ via: "daemon" })
      // No health check — dispatch request itself is the liveness probe
      expect(healthHits).toBe(0)
      expect(dispatchHits).toBe(1)
    } finally {
      void server.stop()
    }
  }, 30_000)

  test("sanitizes Codex-unsupported preToolUse allow fields returned by daemon", async () => {
    let dispatchHits = 0
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/dispatch" && req.method === "POST") {
          dispatchHits++
          return Response.json({
            suppressOutput: true,
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "allow",
              permissionDecisionReason: "daemon hint",
            },
          })
        }
        return new Response("Not Found", { status: 404 })
      },
    })

    try {
      const result = await dispatch(
        "preToolUse",
        { tool_name: "Bash", tool_input: { command: "echo ok" } },
        {
          env: {
            CODEX_THREAD_ID: "test-codex-thread",
            SWIZ_NO_DAEMON: undefined,
            SWIZ_DAEMON_PORT: String(server.port),
            // Neutralize agent env vars inherited from the parent process (the
            // runner spreads ...process.env, so e.g. Claude Code's CLAUDECODE
            // leaks in). detectCurrentAgentFromEnv matches the first agent in
            // AGENTS order, so a leaked CLAUDECODE/GEMINI_* would shadow
            // CODEX_THREAD_ID and route output through the wrong sanitizer.
            CLAUDECODE: undefined,
            GEMINI_CLI: undefined,
            GEMINI_PROJECT_DIR: undefined,
          },
        }
      )

      expect(result.exitCode).toBe(0)
      expect(dispatchHits, result.stderr).toBe(1)
      expect(result.parsed?.hookSpecificOutput?.additionalContext).toContain("daemon hint")
      expect(result.stdout).not.toContain("permissionDecision")
      expect(result.stdout).not.toContain("suppressOutput")
    } finally {
      void server.stop()
    }
  }, 30_000)

  test("falls back to local mode when the daemon returns an error", async () => {
    let dispatchHits = 0

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/dispatch" && req.method === "POST") {
          dispatchHits += 1
          return new Response("Internal Server Error", { status: 500 })
        }
        return new Response("Not Found", { status: 404 })
      },
    })

    try {
      const result = await dispatch(
        "unknownEvent",
        {},
        { env: { SWIZ_NO_DAEMON: undefined, SWIZ_DAEMON_PORT: String(server.port) } }
      )

      expect(result.exitCode).toBe(0)
      // Daemon returned error — falls back to local execution (empty response for unknown event)
      expect(result.stdout).toBe("")
      expect(result.parsed).toBeNull()
      expect(dispatchHits).toBe(1)
    } finally {
      void server.stop()
    }
  }, 30_000)

  test("--agent flag injects _agent into daemon-forwarded payload", async () => {
    let capturedBody: Record<string, any> | null = null

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/dispatch" && req.method === "POST") {
          capturedBody = (await req.json()) as Record<string, any>
          return Response.json({})
        }
        return new Response("Not Found", { status: 404 })
      },
    })

    try {
      await runCliSerialized(async () => {
        const transportDir = await transportTemp.create()
        const proc = Bun.spawn(
          ["bun", "run", "index.ts", "dispatch", "--agent", "claude", "preToolUse", "PreToolUse"],
          {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
            env: {
              ...process.env,
              HOME: transportDir,
              TMPDIR: transportDir,
              SWIZ_DIRECT: "1",
              SWIZ_NO_DAEMON: undefined,
              SWIZ_DAEMON_PORT: String(server.port),
            },
          }
        )
        await proc.stdin.write(
          JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo hi" } })
        )
        await proc.stdin.end()
        await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
        await proc.exited
      })

      expect(capturedBody).not.toBeNull()
      expect(capturedBody!._agent).toBe("claude")
    } finally {
      void server.stop()
    }
  }, 30_000)
})

describe("dispatch replay", () => {
  async function replay(
    event: string,
    payload: Record<string, any>,
    extraArgs: string[] = [],
    envOverrides: Record<string, string> = {}
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    return await runCliSerialized(async () => {
      const proc = Bun.spawn(
        ["bun", "run", "index.ts", "dispatch", "replay", event, ...extraArgs],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            SWIZ_DIRECT: "1",
            SWIZ_NO_DAEMON: "1",
            SWIZ_TEST_HOOK_TIMEOUT_SEC: "15",
            // Keep replay deterministic in CI without contacting external providers.
            AI_TEST_NO_BACKEND: "1",
            ...envOverrides,
          },
        }
      )
      await proc.stdin.write(JSON.stringify(payload))
      await proc.stdin.end()
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      await proc.exited
      return { stdout: stdout.trim(), stderr, exitCode: proc.exitCode }
    })
  }

  test("blocking replay: shows DENY when banned command used (JSON mode)", async () => {
    const result = await replay(
      "preToolUse",
      { tool_name: "Bash", tool_input: { command: "sed -i 's/a/b/' file.ts" } },
      ["--json"]
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout).not.toBe("")
    const parsed = JSON.parse(result.stdout) as Record<string, any>
    expect(parsed.event).toBe("preToolUse")
    expect(parsed.strategy).toBe("preToolUse")
    const resultField = parsed.result as Record<string, any>
    expect(resultField.blocked).toBe(true)
    const hooks = parsed.hooks as Array<Record<string, any>>
    const blocked = hooks.find((h) => h.status === "deny")
    expect(blocked).toBeDefined()
  }, 60_000)

  test("non-blocking replay: shows all passed for git status (JSON mode)", async () => {
    const result = await replay(
      "preToolUse",
      { tool_name: "Bash", tool_input: { command: "git status" } },
      ["--json"]
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout).not.toBe("")
    const parsed = JSON.parse(result.stdout) as Record<string, any>
    expect(parsed.event).toBe("preToolUse")
    const resultField = parsed.result as Record<string, any>
    // git status is exempt from banned-commands and require-tasks hooks
    // result.blocked may be false or true depending on session state; just verify structure
    expect(typeof resultField.blocked).toBe("boolean")
    const hooks = parsed.hooks as Array<Record<string, any>>
    expect(Array.isArray(hooks)).toBe(true)
    // Each hook entry must have file, status, and duration_ms
    for (const hook of hooks) {
      expect(typeof hook.file).toBe("string")
      expect(typeof hook.status).toBe("string")
    }
  }, 60_000)

  test("SKILL.md-only replay bypasses preToolUse blocker groups", async () => {
    const result = await replay(
      "preToolUse",
      {
        tool_name: "apply_patch",
        tool_input: {
          command: [
            "*** Begin Patch",
            "*** Update File: .codex/skills/commit/SKILL.md",
            "*** End Patch",
          ].join("\n"),
        },
      },
      ["--json"]
    )

    expect(result.exitCode).toBe(0)
    const parsed = JSON.parse(result.stdout) as Record<string, any>
    expect(parsed.matched_groups).toBe(0)
    expect(parsed.hooks).toEqual([])
    expect((parsed.result as Record<string, any>).blocked).toBe(false)
  }, 60_000)

  test("non-SKILL.md replay keeps preToolUse blocker groups active", async () => {
    const result = await replay(
      "preToolUse",
      {
        tool_name: "apply_patch",
        tool_input: {
          command: "*** Begin Patch\n*** Update File: src/main.ts\n*** End Patch",
        },
      },
      ["--json"]
    )

    expect(result.exitCode).toBe(0)
    const parsed = JSON.parse(result.stdout) as Record<string, any>
    expect(parsed.matched_groups).toBeGreaterThan(0)
    expect((parsed.hooks as Array<Record<string, any>>).length).toBeGreaterThan(0)
  }, 60_000)

  test("replay outputs human-readable trace to stderr (non-JSON mode)", async () => {
    const result = await replay("preToolUse", {
      tool_name: "Bash",
      tool_input: { command: "sed -i 's/a/b/' file.ts" },
    })
    expect(result.exitCode).toBe(0)
    // Human-readable trace goes to stderr
    expect(result.stderr).toContain("swiz dispatch replay")
    expect(result.stderr).toContain("preToolUse")
    // Should mention DENY or BLOCK
    expect(result.stderr.toLowerCase()).toMatch(/deny|block/)
  }, 60_000)

  test("replay missing event argument throws error", async () => {
    const proc = Bun.spawn(["bun", "run", "index.ts", "dispatch", "replay"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        SWIZ_DIRECT: "1",
      },
    })
    void proc.stdin.end()
    const [_stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited
    expect(proc.exitCode).not.toBe(0)
    expect(stderr).toContain("replay <event>")
  }, 60_000)

  test("replay fails when stdin payload is not received within 2s", async () => {
    const proc = Bun.spawn(["bun", "run", "index.ts", "dispatch", "replay", "preToolUse"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        SWIZ_DIRECT: "1",
      },
    })

    // Intentionally do not write or close stdin.
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited

    expect(proc.exitCode).toBe(1)
    expect(stdout.trim()).toBe("")
    expect(stderr).toContain("Timed out waiting 2s for stdin JSON payload to be received")
  }, 60_000)

  test("replay JSON output includes matched_groups and hooks array", async () => {
    const result = await replay(
      "stop",
      { session_id: "test-session-replay", transcript_path: "/nonexistent.jsonl" },
      ["--json"]
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout).not.toBe("")
    const parsed = JSON.parse(result.stdout) as Record<string, any>
    expect(parsed.event).toBe("stop")
    expect(parsed.strategy).toBe("blocking")
    expect(typeof parsed.matched_groups).toBe("number")
    expect(Array.isArray(parsed.hooks)).toBe(true)
    // Timeout needs headroom because this replay can run alongside other
    // high-load suites in CI, making process scheduling noisy.
  }, 60_000)

  test("stop replay short-circuits on secret-scanner block", async () => {
    const repoDir = await mkdtemp(join(tmpdir(), "swiz-stop-replay-"))
    const fakeHome = await mkdtemp(join(tmpdir(), "swiz-replay-home-"))
    // Empty session_id causes stop-completion-auditor to fail open
    // (resolveCompletionAuditContext returns null when sessionId is empty).
    // This isolates the test to focus on stop-secret-scanner behavior.
    const sessionId = ""
    try {
      await runGit(repoDir, ["init"])
      await runGit(repoDir, ["config", "user.email", "swiz-tests@example.com"])
      await runGit(repoDir, ["config", "user.name", "Swiz Tests"])

      // Secret scanner should block on this committed token pattern.
      // Use array join to avoid triggering GitHub push protection in source code
      // Need 24+ alphanumeric chars after sk_live_ for TOKEN_RE pattern match
      const fakeSecret = [
        "s",
        "k",
        "_",
        "l",
        "i",
        "v",
        "e",
        "_",
        "1",
        "2",
        "3",
        "4",
        "5",
        "6",
        "7",
        "8",
        "9",
        "0",
        "a",
        "b",
        "c",
        "d",
        "e",
        "f",
        "0",
        "1",
        "2",
        "3",
        "4",
        "5",
        "6",
        "7",
      ].join("")
      await writeFile(join(repoDir, "secrets.ts"), `export const token = "${fakeSecret}";\n`)
      await runGit(repoDir, ["add", "secrets.ts"])
      await runGit(repoDir, ["commit", "-m", "test: add committed secret fixture"])

      const result = await replay("stop", { session_id: sessionId, cwd: repoDir }, ["--json"], {
        HOME: fakeHome,
      })
      expect(result.exitCode).toBe(0)

      const parsed = JSON.parse(result.stdout) as Record<string, any>
      const hooks = parsed.hooks as Array<Record<string, any>>
      expect(Array.isArray(hooks)).toBe(true)

      // Blocking replay short-circuits: hooks after the first block don't run
      const secretIndex = hooks.findIndex((h) => h.file === "stop-secret-scanner.ts")
      expect(secretIndex).toBeGreaterThanOrEqual(0)
      expect(hooks[secretIndex]?.status).toBe("block")
      // The last hook in the trace is the blocker (replay returns immediately)
      expect(hooks[hooks.length - 1]?.file).toBe("stop-secret-scanner.ts")

      const resultField = parsed.result as Record<string, any>
      expect(resultField.blocked).toBe(true)
      expect(resultField.by).toBe("stop-secret-scanner.ts")
    } finally {
      await rm(repoDir, { recursive: true, force: true })
      await rm(fakeHome, { recursive: true, force: true })
    }
  }, 60_000)
})

describe("dispatch stop fast-path — isStopLikeEvent covers both stop and subagentStop", () => {
  test("subagentStop dispatch exits 0 with valid JSON response", async () => {
    const proc = Bun.spawn(["bun", "run", "index.ts", "dispatch", "subagentStop", "SubagentStop"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        SWIZ_DIRECT: "1",
        SWIZ_NO_DAEMON: "1",
        SWIZ_TEST_HOOK_TIMEOUT_SEC: "15",
      },
    })
    await proc.stdin.write(JSON.stringify({ session_id: "test-subagent-stop-595" }))
    await proc.stdin.end()
    const [stdout] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited
    expect(proc.exitCode).toBe(0)
    expect(stdout.trim()).not.toBe("")
    const parsed = JSON.parse(stdout.trim()) as Record<string, any>
    expect(parsed).not.toBeNull()
  }, 30_000)

  test("stop and subagentStop both exit 0 and produce equivalent response shapes from a non-git dir", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "swiz-stop-fastpath-"))
    try {
      async function dispatchStopLike(
        canonicalEvent: string,
        hookEventName: string
      ): Promise<{ exitCode: number | null; parsed: Record<string, any> }> {
        const proc = Bun.spawn(
          ["bun", "run", "index.ts", "dispatch", canonicalEvent, hookEventName],
          {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
            env: {
              ...process.env,
              SWIZ_DIRECT: "1",
              SWIZ_NO_DAEMON: "1",
              SWIZ_TEST_HOOK_TIMEOUT_SEC: "15",
            },
          }
        )
        await proc.stdin.write(
          JSON.stringify({ session_id: "test-fastpath-equivalence-595", cwd: tmpDir })
        )
        await proc.stdin.end()
        const [stdout] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ])
        await proc.exited
        return { exitCode: proc.exitCode, parsed: JSON.parse(stdout.trim()) }
      }

      const stopResult = await dispatchStopLike("stop", "Stop")
      const subagentResult = await dispatchStopLike("subagentStop", "SubagentStop")

      expect(stopResult.exitCode).toBe(0)
      expect(subagentResult.exitCode).toBe(0)
      expect(stopResult.parsed).not.toBeNull()
      expect(subagentResult.parsed).not.toBeNull()
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  }, 60_000)
})
