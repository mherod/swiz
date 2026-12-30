import { afterAll } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { getGitClient, withGitClient } from "../git/client.ts"
import { MockGitClient } from "../git/mock-client.ts"
import { projectKeyFromCwd } from "../project-key.ts"
import { DEFAULT_SETTINGS } from "../settings/persistence.ts"
import type { EffectiveSwizSettings, SwizSettings } from "../settings/types.ts"
import { getSessionTasksDir, getTasksRoot, type SessionTask } from "../tasks/task-recovery.ts"
import {
  sessionStoreKey,
  type Task,
  writeTask as writeRepositoryTask,
} from "../tasks/task-repository.ts"
import type { Command } from "../types.ts"
import { extractPreToolSurfaceDecision, getHookSpecificOutput } from "./hook-specific-output.ts"
import { testSandboxHome } from "./test-sandbox-home.ts"

const REPO_ROOT = resolve(import.meta.dir, "../..")

/** Shared type alias for loosely-typed JSON objects in tests. */
export type JsonObject = Record<string, any>

export interface InProcessCommandResult {
  stdout: string
  stderr: string
  exitCode: number
}

/**
 * Run a command through its public `Command.run()` boundary.
 *
 * CLI subprocesses belong in the small set of tests that verify process-level
 * contracts. Command behavior tests use this helper so Bun startup, environment
 * setup, and unrelated CLI module initialization are not repeated per case.
 */
interface ProcessEnvBackup {
  originalEnv: Map<string, string | undefined>
  originalCwd: string
  originalExitCode: typeof process.exitCode
  originalLog: typeof console.log
  originalError: typeof console.error
}

function backupProcessState(
  envOverrides: Record<string, string | undefined> | undefined,
  stdout: string[],
  stderr: string[]
): ProcessEnvBackup {
  const originalEnv = new Map<string, string | undefined>()
  const originalCwd = process.cwd()
  const originalExitCode = process.exitCode
  const commandConsole = globalThis.console
  const originalLog = commandConsole.log
  const originalError = commandConsole.error

  for (const [key, value] of Object.entries(envOverrides ?? {})) {
    originalEnv.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  commandConsole.log = (...values: unknown[]) => {
    stdout.push(values.map(String).join(" "))
  }
  commandConsole.error = (...values: unknown[]) => {
    stderr.push(values.map(String).join(" "))
  }

  return { originalEnv, originalCwd, originalExitCode, originalLog, originalError }
}

function restoreProcessState(backup: ProcessEnvBackup): void {
  globalThis.console.log = backup.originalLog
  globalThis.console.error = backup.originalError
  process.chdir(backup.originalCwd)
  process.exitCode = backup.originalExitCode
  for (const [key, value] of backup.originalEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

async function executeCommandWithCwd<TOptions>(
  command: Command<TOptions>,
  args: string[],
  options: { commandOptions?: TOptions; cwd?: string },
  stderr: string[]
): Promise<0 | 1> {
  try {
    if (options.cwd) process.chdir(options.cwd)
    process.exitCode = 0
    await command.run(args, options.commandOptions)
    return process.exitCode === 0 ? 0 : 1
  } catch (error) {
    stderr.push(error instanceof Error ? error.message : String(error))
    return 1
  }
}

/**
 * Run a command through its public `Command.run()` boundary.
 *
 * CLI subprocesses belong in the small set of tests that verify process-level
 * contracts. Command behavior tests use this helper so Bun startup, environment
 * setup, and unrelated CLI module initialization are not repeated per case.
 */
export async function runCommandInProcess<TOptions>(
  command: Command<TOptions>,
  args: string[],
  options: {
    commandOptions?: TOptions
    cwd?: string
    env?: Record<string, string | undefined>
  } = {}
): Promise<InProcessCommandResult> {
  await acquireEnvLock()
  const stdout: string[] = []
  const stderr: string[] = []
  const backup = backupProcessState(options.env, stdout, stderr)

  let exitCode: 0 | 1 = 0
  try {
    exitCode = await executeCommandWithCwd(command, args, options, stderr)
  } finally {
    restoreProcessState(backup)
    releaseEnvLockFn()
  }

  return {
    stdout: stdout.length > 0 ? `${stdout.join("\n")}\n` : "",
    stderr: stderr.length > 0 ? `${stderr.join("\n")}\n` : "",
    exitCode,
  }
}

/**
 * Build a full SwizSettings object for test fixtures.
 * Derives defaults from the registry so tests don't need to list every field.
 * Adding a new registry entry won't break tests that use this helper.
 */
export function buildTestSettings(overrides: Partial<SwizSettings> = {}): SwizSettings {
  return { ...DEFAULT_SETTINGS, ...overrides }
}

/**
 * Build an EffectiveSwizSettings object for test fixtures.
 * Strips sessions/disabledHooks and adds source; override any field as needed.
 */
export function buildEffectiveTestSettings(
  overrides: Partial<EffectiveSwizSettings> = {}
): EffectiveSwizSettings {
  const { sessions: _s, disabledHooks: _d, ...base } = DEFAULT_SETTINGS
  return { ...base, source: "global" as const, ...overrides }
}

/**
 * Result of an in-process dispatch call. Mirrors the fields tests used to
 * extract from subprocess stdout, so converting from `Bun.spawn([...dispatch])`
 * to `dispatchInProcess()` is a mechanical rename of the destructure.
 */
interface DispatchInProcessResult {
  /** Raw response object returned by the dispatch engine. */
  response: Record<string, any>
  /** Alias for `response` — matches the `parsed` field from the old subprocess helper. */
  parsed: Record<string, any> | null
  /** JSON serialization of the response, empty string when the response is `{}`. */
  stdout: string
  /** Empty string placeholder so callers that check `result.stderr` don't crash. */
  stderr: string
  /** Always 0 for in-process success. Dispatch throws on hard failure. */
  exitCode: number | null
}

/**
 * Run `swiz dispatch <event>` in-process by calling `executeDispatch` directly.
 *
 * Replaces `Bun.spawn(["bun", "run", "index.ts", "dispatch", event], ...)` —
 * avoids ~200-300ms Bun cold-start and module-init cost per test.
 *
 * The full CLI path (`runDispatch`) reads stdin, probes the daemon, writes to
 * stdout, and calls `process.exit(0)`. None of that is useful in tests. This
 * helper skips straight to `executeDispatch(req)` which returns the response
 * object directly. Tests that previously parsed `stdout.trim()` as JSON can
 * read `result.parsed` instead.
 *
 * Payload normalization matches `runDispatch`: default `cwd` to `process.cwd()`,
 * default `session_id` to the env or "unknown-session".
 */
export async function dispatchInProcess(
  canonicalEvent: string,
  payload: JsonObject,
  opts?: { hookEventName?: string }
): Promise<DispatchInProcessResult> {
  const { executeDispatch } = await import("../dispatch/execute.ts")
  const { normalizeAgentHookPayload } = await import("../dispatch/payload-normalize.ts")
  const normalized: JsonObject = { ...payload }
  normalizeAgentHookPayload(normalized)
  if (!normalized.cwd) normalized.cwd = process.cwd()
  if (!normalized.session_id) {
    normalized.session_id = process.env.GEMINI_SESSION_ID || "unknown-session"
  }
  const hookEventName = opts?.hookEventName ?? canonicalEvent
  const { response } = await executeDispatch({
    canonicalEvent,
    hookEventName,
    payloadStr: JSON.stringify(normalized),
    preParsedPayload: normalized,
  })
  const isEmpty = Object.keys(response).length === 0
  const stdout = isEmpty ? "" : JSON.stringify(response)
  return {
    response,
    parsed: isEmpty ? null : response,
    stdout,
    stderr: "",
    exitCode: 0,
  }
}

/** Simplified hook result for tests that check blocked/allowed state. */
export interface SimpleHookResult {
  blocked: boolean
  reason: string
}

/** Extended hook result that also tracks advisory (non-blocking) hints. */
export interface AdvisoryHookResult extends SimpleHookResult {
  advisory: boolean
}

/** Write a `.swiz/state.json` file into the given directory. */
export async function writeState(dir: string, state: string): Promise<void> {
  const configDir = join(dir, ".swiz")
  await mkdir(configDir, { recursive: true })
  await Bun.write(join(configDir, "state.json"), JSON.stringify({ state }))
}

/**
 * Concurrent-safe temporary directory manager for bun tests.
 *
 * Registers an afterAll hook so directories are removed after ALL tests in the
 * file complete — not after each individual test. This prevents concurrent
 * sibling tests from having their directories deleted mid-run, which causes
 * ENOENT errors in Bun.spawn({ cwd }) calls.
 *
 * Usage:
 *   const tmp = useTempDir("swiz-my-prefix-")
 *   const dir = await tmp.create()          // uses default prefix
 *   const dir = await tmp.create("other-")  // override prefix for this dir
 */
export function useTempDir(defaultPrefix = "swiz-test-"): {
  create: (prefix?: string) => Promise<string>
} {
  const dirs: string[] = []

  afterAll(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop()!
      await rm(dir, { recursive: true, force: true })
    }
  })

  return {
    async create(prefix = defaultPrefix): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), prefix))
      dirs.push(dir)
      return dir
    },
  }
}

export interface HookResult {
  exitCode: number | null
  stdout: string
  stderr: string
  /** Parsed JSON from stdout, if parseable. */
  json?: Record<string, any> | null
  decision?: string
  reason?: string
}

export const AGENT_ENV_KEYS = [
  "CLAUDECODE",
  "CURSOR_TRACE_ID",
  "CURSOR_SANDBOX_ENV_RESTORE",
  "GEMINI_CLI",
  "GEMINI_PROJECT_DIR",
  "CODEX_MANAGED_BY_NPM",
  "CODEX_THREAD_ID",
] as const

/**
 * Merge `process.env` with overrides. Keys set to `undefined` are removed.
 * `HOME: undefined` becomes `HOME: ""` because Bun.spawn re-injects the real
 * home from the OS when `HOME` is omitted from the env object. Its transpiler
 * cache is disabled in that case so Bun does not create a relative `Library/`.
 */
function mergeHookEnv(overrides: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key]
    } else {
      env[key] = value
    }
  }
  if (Object.hasOwn(overrides, "HOME") && overrides.HOME === undefined) {
    env.HOME = ""
    if (!Object.hasOwn(overrides, "BUN_RUNTIME_TRANSPILER_CACHE_PATH")) {
      env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0"
    }
  }
  return env
}

/**
 * Build a subprocess env for hook tests without inheriting the agent that is
 * running the test suite. Individual tests can still opt into an agent signal
 * by passing that key in `overrides`.
 */
export function neutralAgentEnv(
  overrides: Record<string, string | undefined> = {}
): Record<string, string> {
  const env = mergeHookEnv(overrides)
  for (const key of AGENT_ENV_KEYS) {
    if (!Object.hasOwn(overrides, key)) delete env[key]
  }
  return env
}

/**
 * Build process-env overrides that remove every ambient agent signal.
 *
 * Unlike `neutralAgentEnv`, this returns only the keys that must be changed, so
 * `runHookInProcess` can apply and restore them under its environment lock.
 */
export function neutralAgentEnvOverrides(
  overrides: Record<string, string | undefined> = {}
): Record<string, string | undefined> {
  return {
    ...Object.fromEntries(AGENT_ENV_KEYS.map((key) => [key, undefined])),
    ...overrides,
  }
}

/**
 * Run a SwizHook default-export in-process without spawning a subprocess.
 *
 * Dynamic-imports the script, invokes `hook.run(payload)` inside
 * `withInlineSwizHookRun` so subprocess-only helpers (`denyPreToolUse`,
 * `emitContext`, …) redirect via `SwizHookExit` instead of calling
 * `process.exit`. Returns the same shape as the subprocess `runHook`.
 *
 * Environment and cwd overrides are serialized and restored by this helper.
 * Hooks that resolve environment values at module initialization still need a
 * subprocess contract test; ordinary behavior tests should use this boundary.
 *
 * Unless `options.env` sets `HOME`, the run uses this process's sandbox home (`testSandboxHome`),
 * so tasks, sentinels and state a hook writes never reach the developer's real home (#924).
 * Pass `HOME` explicitly to inspect what a hook wrote.
 */
// eslint-disable-next-line complexity
export async function runHookInProcess(
  script: string,
  stdinPayload: Record<string, any>,
  options: {
    cwd?: string
    env?: Record<string, string | undefined>
  } = {}
): Promise<HookResult> {
  await acquireEnvLock()
  const originalCwd = process.cwd()
  const originalEnv = new Map<string, string | undefined>()
  try {
    const env = Object.hasOwn(options.env ?? {}, "HOME")
      ? (options.env ?? {})
      : { ...options.env, HOME: await testSandboxHome() }
    for (const [key, value] of Object.entries(env)) {
      originalEnv.set(key, process.env[key])
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (options.cwd) process.chdir(options.cwd)

    const { withInlineSwizHookRun, SwizHookExit } = await import("../inline-hook-context.ts")
    const absPath = resolve(REPO_ROOT, script)
    const mod = (await import(absPath)) as { default?: { run?: (input: any) => Promise<any> } }
    const hook = mod.default
    if (!hook || typeof hook.run !== "function") {
      throw new Error(`${script} does not default-export a SwizHook; use runHook() instead`)
    }
    let output: Record<string, any> | null = null
    try {
      const result = await withInlineSwizHookRun(() => hook.run!(stdinPayload))
      if (result && typeof result === "object") {
        output = result as Record<string, any>
      }
    } catch (err) {
      if (err instanceof SwizHookExit) {
        output = err.output as Record<string, any>
      } else {
        throw err
      }
    }
    const hasOutput = output !== null && Object.keys(output).length > 0
    const stdout = hasOutput ? JSON.stringify(output) : ""
    let decision: string | undefined
    let reason: string | undefined
    let json: Record<string, any> | null = null
    if (hasOutput && output) {
      json = output
      const surface = extractPreToolSurfaceDecision(output)
      decision =
        surface.decision ?? (typeof output.decision === "string" ? output.decision : undefined)
      reason = surface.reason ?? (typeof output.reason === "string" ? output.reason : undefined)
    }
    return { exitCode: 0, stdout, stderr: "", json, decision, reason }
  } finally {
    process.chdir(originalCwd)
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    releaseEnvLockFn()
  }
}

/**
 * Run `fn` with HOME pointed at `testSandboxHome()`, under the env lock (#924).
 *
 * For tests that call task-writing code directly; hook runs already get this from
 * `runHookInProcess`. The lock is not reentrant, so `fn` must not call `runHookInProcess`.
 */
export async function withSandboxHome<T>(fn: () => Promise<T>): Promise<T> {
  await acquireEnvLock()
  const originalHome = process.env.HOME
  try {
    process.env.HOME = await testSandboxHome()
    return await fn()
  } finally {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    releaseEnvLockFn()
  }
}

/**
 * Run a hook script as a subprocess with controlled env.
 * Returns parsed hookSpecificOutput decision if present.
 *
 * Prefer `runHookInProcess` for new tests — it avoids the Bun cold-start cost.
 * This function stays on the subprocess path when env isolation is part of the
 * contract because some legacy hooks still resolve HOME at module load.
 */
export async function runHook(
  script: string,
  stdinPayload: Record<string, any>,
  envOverrides: Record<string, string | undefined> = {}
): Promise<HookResult> {
  if (Object.keys(envOverrides).length === 0) {
    return await runHookInProcess(script, stdinPayload)
  }

  const payload = JSON.stringify(stdinPayload)
  const env = neutralAgentEnv(envOverrides)
  const absPath = resolve(REPO_ROOT, script)

  const proc = Bun.spawn([process.execPath, absPath], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env,
  })
  await proc.stdin.write(payload)
  await proc.stdin.end()

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited

  let decision: string | undefined
  let reason: string | undefined
  let json: Record<string, any> | null = null

  if (stdout.trim()) {
    try {
      const parsed = JSON.parse(stdout.trim()) as Record<string, any>
      json = parsed
      const surface = extractPreToolSurfaceDecision(parsed)
      decision = surface.decision
      reason = surface.reason
    } catch {}
  }

  return { exitCode: proc.exitCode, stdout: stdout.trim(), stderr, json, decision, reason }
}

/**
 * Create a temp directory that looks like a real project (git repo + CLAUDE.md
 * with an old mtime) so memory-enforcement hooks fire without cooldown bypass.
 * Pass the `create` method from a `useTempDir()` instance so cleanup is managed
 * by the caller's afterAll hook.
 */
export async function createEnforcementProjectDir(makeDir: () => Promise<string>): Promise<string> {
  const dir = await makeDir()
  await initTestGitRepo(dir)
  const claudeMd = join(dir, "CLAUDE.md")
  await writeFile(claudeMd, "# Guide\n")
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await utimes(claudeMd, twoHoursAgo, twoHoursAgo)
  return dir
}

type BashHookRunOpts = {
  toolName?: string
  cwd?: string
  transcript_path?: string
  session_id?: string
}

function bashHookPayloadJson(command: string, opts: BashHookRunOpts): string {
  return JSON.stringify({
    tool_name: opts.toolName ?? "Bash",
    tool_input: { command, ...(opts.cwd !== undefined && { cwd: opts.cwd }) },
    ...(opts.cwd !== undefined && { cwd: opts.cwd }),
    ...(opts.transcript_path !== undefined && { transcript_path: opts.transcript_path }),
    ...(opts.session_id !== undefined && { session_id: opts.session_id }),
  })
}

function parsePreToolUseHookStdout(stdout: string): {
  decision?: string
  reason?: string
} | null {
  try {
    const parsed = JSON.parse(stdout) as Record<string, any>
    const surface = extractPreToolSurfaceDecision(parsed)
    if (surface.decision || surface.reason) return surface

    // Codex strips explicit allow decisions from PreToolUse output. In hook
    // subprocess tests, a parsed PreToolUse envelope with no deny surface still
    // represents an allow outcome.
    const hso = getHookSpecificOutput(parsed)
    if (hso?.hookEventName === "PreToolUse") {
      return { decision: "allow" }
    }
    return surface
  } catch {
    return null
  }
}

/**
 * Run a PreToolUse Bash hook as a subprocess with a shell-command payload.
 * Used by test suites for hooks that inspect Bash commands (no-npm, banned-commands, etc.).
 */
export async function runBashHook(
  script: string,
  command: string,
  opts: BashHookRunOpts = {}
): Promise<{ decision?: string; reason?: string; stdout: string }> {
  const payload = JSON.parse(bashHookPayloadJson(command, opts)) as Record<string, any>
  const result = await runHookInProcess(script, payload)
  const stdout = result.stdout.trim()
  const parsed = parsePreToolUseHookStdout(stdout)
  if (!stdout || !parsed) return { stdout }
  return { ...parsed, stdout }
}

interface FileEditHookResult {
  decision?: string
  reason?: string
  rawOutput: string
}

/**
 * Run a PreToolUse file-edit hook (Edit/Write) as a subprocess and parse its output.
 * Used by test suites for hooks that inspect file content (ts-ignore, eslint-disable, etc.).
 */
export async function runFileEditHook(
  script: string,
  opts: {
    filePath?: string
    oldString?: string
    newString?: string
    content?: string
    toolName?: string
  }
): Promise<FileEditHookResult> {
  const payload = {
    tool_name: opts.toolName ?? "Edit",
    tool_input: {
      file_path: opts.filePath ?? "src/app.ts",
      old_string: opts.oldString,
      new_string: opts.newString,
      content: opts.content,
    },
  }

  const rawOutput = (await runHookInProcess(script, payload)).stdout
  if (!rawOutput.trim()) return { rawOutput }
  try {
    const parsed = JSON.parse(rawOutput.trim()) as Record<string, any>
    const surface = extractPreToolSurfaceDecision(parsed)
    if (surface.decision || surface.reason) {
      return {
        ...surface,
        rawOutput,
      }
    }

    const hso = getHookSpecificOutput(parsed)
    return {
      ...(hso?.hookEventName === "PreToolUse" ? { decision: "allow" } : {}),
      rawOutput,
    }
  } catch {
    return { rawOutput }
  }
}

// ─── Workflow-gate transcript test helpers ───────────────────────────────────

export function skillLine(skillName: string): string {
  return JSON.stringify({
    type: "assistant",
    message: {
      content: [{ type: "tool_use", id: "t1", name: "Skill", input: { skill: skillName } }],
    },
  })
}

export function textLine(text: string): string {
  return JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text }] },
  })
}

export async function writeTranscript(path: string, lines: string[]): Promise<void> {
  await writeFile(path, `${lines.filter(Boolean).join("\n")}\n`)
}

interface WorkflowHookResult {
  decision?: string
  reason?: string
  raw: string
}

interface MockTestRepoState {
  branch: string
  remoteUrl: string
}

const mockTestRepos = new Map<string, MockTestRepoState>()

export function mockGitClientForTestRepo(cwd: string): MockGitClient | null {
  const state = mockTestRepos.get(cwd)
  if (!state) return null
  return new MockGitClient((args) => {
    if (args[0] === "rev-parse" && args[1] === "--git-dir") return ".git\n"
    if (args[0] === "branch" && args[1] === "--show-current") return `${state.branch}\n`
    if (args[0] === "remote" && args[1] === "get-url") return `${state.remoteUrl}\n`
    return { exitCode: 0 }
  })
}

export function makeWorkflowHookRunner(
  hookScript: string
): (opts: {
  cwd: string
  toolName: string
  command?: string
  filePath?: string
  transcriptPath?: string
}) => Promise<WorkflowHookResult> {
  // eslint-disable-next-line complexity
  return async (opts) => {
    const toolInput: Record<string, any> =
      opts.toolName === "Bash"
        ? { command: opts.command ?? "echo hello", cwd: opts.cwd }
        : { file_path: opts.filePath ?? join(opts.cwd, "file.ts"), new_string: "x" }
    const payload = {
      tool_name: opts.toolName,
      tool_input: toolInput,
      cwd: opts.cwd,
      transcript_path: opts.transcriptPath ?? "",
    }
    const client = mockGitClientForTestRepo(opts.cwd)
    const result = client
      ? await withGitClient(client, () => runHookInProcess(hookScript, payload))
      : await runHookInProcess(hookScript, payload)
    const trimmed = result.stdout.trim()
    if (!trimmed) return { raw: trimmed }
    const parsed = JSON.parse(trimmed) as Record<string, any>
    const hso = parsed.hookSpecificOutput as Record<string, any> | undefined
    const decision = (hso?.permissionDecision as string) ?? (parsed.decision as string) ?? undefined
    const reason =
      (hso?.permissionDecisionReason as string) ?? (parsed.reason as string) ?? undefined
    return { decision, reason, raw: trimmed }
  }
}

// ─── Git repo fixtures for stop-hook integration tests ──────────────────────

/**
 * The first index operation can start a detached Git monitor. Override an
 * inherited core.fsmonitor in the fixture itself, including for subprocesses
 * that use a different HOME or discard Git environment variables.
 */
export async function initTestGitRepo(dir: string, initialBranch?: string): Promise<void> {
  if (!dir.trim() || existsSync(join(dir, ".git"))) {
    throw new Error("A Git fixture requires a fresh directory")
  }
  const init = ["init", "-q"]
  if (initialBranch) init.push("-b", initialBranch)
  for (const args of [init, ["config", "--local", "core.fsmonitor", "false"]]) {
    const result = await getGitClient().run(args, { cwd: dir })
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  }
}

/**
 * Create a lightweight git-shaped project for workflow hook tests.
 *
 * The returned directory is not a real git repository. `makeWorkflowHookRunner`
 * supplies a mock GitClient for it, covering the branch/repo queries those
 * hooks need without spending several git subprocesses per assertion.
 */
export async function createMockTestRepo(
  remoteUrl: string,
  opts: { featureBranch?: string } = {}
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "swiz-test-repo-"))
  await writeFile(join(dir, "README.md"), "hello\n")
  mockTestRepos.set(dir, {
    branch: opts.featureBranch ?? "main",
    remoteUrl,
  })
  return dir
}

/** Run a git command in a directory; returns stdout trimmed. */
export async function runGit(dir: string, args: string[]): Promise<string> {
  const p = await getGitClient().run(args, { cwd: dir })
  return p.stdout.trim()
}

/**
 * Create a temporary git repo with optional seed commits.
 * Requires a `useTempDir` instance for lifecycle management.
 *
 * @param tmp - A `useTempDir()` instance that manages cleanup
 * @param opts
 * @param opts.suffix - Suffix appended to the temp dir prefix (default: "")
 * @param opts.seedCommits - Number of empty seed commits (default: 1)
 */
export async function makeTempGitRepo(
  tmp: ReturnType<typeof useTempDir>,
  opts: { suffix?: string; seedCommits?: number } = {}
): Promise<string> {
  const { suffix = "", seedCommits = 1 } = opts
  const dir = await tmp.create(`swiz-test-git${suffix}-`)
  await initTestGitRepo(dir)
  await runGit(dir, ["config", "user.email", "test@example.com"])
  await runGit(dir, ["config", "user.name", "Test"])
  for (let i = 0; i < seedCommits; i++) {
    await runGit(dir, ["commit", "--allow-empty", "-m", i === 0 ? "init" : `seed ${i}`])
  }
  return dir
}

/** Write a file, stage it, and create a commit. Creates parent directories as needed. */
export async function commitFile(dir: string, relPath: string, content: string): Promise<void> {
  const parts = relPath.split("/")
  if (parts.length > 1) {
    await mkdir(join(dir, ...parts.slice(0, -1)), { recursive: true })
  }
  await writeFile(join(dir, relPath), content)
  await runGit(dir, ["add", relPath])
  await runGit(dir, ["commit", "-m", `add ${relPath}`])
}

/** Join transcript JSONL entries into a single string for test fixtures. */
export function makeTranscript(...entries: string[]): string {
  return entries.join("\n")
}

/**
 * Create a bare git repository suitable for hook tests that inspect git state.
 * If `featureBranch` is supplied, checks out that branch before adding the remote.
 * The returned directory is NOT managed by useTempDir — callers must clean up if needed.
 */
export async function createTestRepo(
  remoteUrl: string,
  opts: { featureBranch?: string } = {}
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "swiz-test-repo-"))
  const run = (args: string[]) => getGitClient().runSync(args, { cwd: dir, env: process.env })
  await initTestGitRepo(dir)
  run(["config", "user.email", "test@example.com"])
  run(["config", "user.name", "Test User"])
  await writeFile(join(dir, "README.md"), "hello\n")
  run(["add", "README.md"])
  run(["commit", "-m", "init"])
  run(["branch", "-M", "main"])
  if (opts.featureBranch) {
    run(["checkout", "-b", opts.featureBranch])
  }
  run(["remote", "add", "origin", remoteUrl])
  return dir
}

/**
 * Write a stub Claude session transcript file at ~/.claude/projects/<key>/<sessionId>.jsonl.
 * Pass `content` to seed the file with specific JSONL lines; omit for an empty transcript.
 */
export async function writeClaudeSession(
  homeDir: string,
  cwd: string,
  sessionId: string,
  content = ""
): Promise<void> {
  const projectKey = projectKeyFromCwd(cwd)
  const dir = join(homeDir, ".claude", "projects", projectKey)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${sessionId}.jsonl`), content)
}

/** Write a production-shaped task into an explicitly supplied test home. */
export async function writeTask(
  homeDir: string,
  sessionId: string,
  task: Pick<Task, "id" | "subject" | "status"> & Partial<Task>
): Promise<void> {
  const tasksDir = getTasksRoot(homeDir)
  if (!tasksDir) throw new Error("A test home is required")
  await writeRepositoryTask(
    sessionStoreKey(sessionId),
    { description: "", blocks: [], blockedBy: [], ...task },
    undefined,
    tasksDir
  )
}

/** Preserve deliberate legacy, malformed, or historical records without writer side effects. */
export async function writeRawTaskFixture(
  homeDir: string,
  sessionId: string,
  task: { id: string; [key: string]: unknown }
): Promise<void> {
  const dir = getSessionTasksDir(sessionId, homeDir)
  if (!dir) throw new Error("Failed to resolve session tasks directory")
  await mkdir(dir, { recursive: true })
  await Bun.write(join(dir, `${task.id}.json`), JSON.stringify(task, null, 2))
}

let envLock: Promise<void> = Promise.resolve()
let releaseEnvLock: (() => void) | null = null

/**
 * Acquire a sequential environment lock to serialize tests that mutate
 * process-wide shared environment variables or singletons.
 */
export async function acquireEnvLock(): Promise<void> {
  const previous = envLock
  let release!: () => void
  envLock = new Promise<void>((resolve) => {
    release = resolve
  })
  await previous
  // Publish only the callback for the lock that has actually been acquired.
  // A queued caller must not replace the active holder's release callback
  // while it is still waiting for that holder to finish.
  releaseEnvLock = release
}

/**
 * Release the sequential environment lock.
 */
export function releaseEnvLockFn(): void {
  if (releaseEnvLock) {
    const release = releaseEnvLock
    releaseEnvLock = null
    release()
  }
}

/** Construct a test SessionTask fixture with optional subject and status. */
export function makeSessionTask(id: string, status: string, subject?: string): SessionTask {
  return {
    id,
    subject: subject ?? `Task ${id}`,
    status,
    description: `Task ${id} description`,
    statusChangedAt: new Date().toISOString(),
    elapsedMs: 0,
    startedAt: status === "in_progress" ? Date.now() : null,
    completedAt: status === "completed" ? Date.now() : null,
  }
}
