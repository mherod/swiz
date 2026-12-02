/** CLI-only launchd lifecycle. Never import this executor from the MCP tool/daemon path. */

import { constants } from "node:fs"
import { access, chmod, mkdir, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import {
  BOOMERANG_OUTPUT_LIMIT,
  type BoomerangReceipt,
  type BoomerangRequest,
  boomerangRequestSchema,
  boomerangUid,
  ensureBoomerangRoot,
  readBoomerangReceipt,
} from "./boomerang.ts"
import { renderLaunchAgentPlist } from "./launch-agent-plist.ts"
import {
  inspectGuiLaunchAgent,
  type LaunchAgentRuntime,
  launchAgentRuntime,
} from "./launch-agents.ts"
import { swizBoomerangRoot } from "./temp-paths.ts"
import { findInstallWithoutRegistry } from "./utils/dependency-commands.ts"
import { quotePosixShellArg } from "./utils/shell-patterns.ts"

/** User arguments remain separate argv entries; none are interpolated into shell source. */
export const BOOMERANG_WRAPPER = [
  "status=$1",
  "shift",
  '"$@"',
  "code=$?",
  'printf \'%s\\n\' "$code" > "$status.tmp" && /bin/mv -f "$status.tmp" "$status"',
  'exit "$code"',
].join("\n")

interface RunOptions {
  runtime?: LaunchAgentRuntime
  platform?: NodeJS.Platform
  root?: string
  signal?: AbortSignal
  output?: (stream: "stdout" | "stderr", chunk: Uint8Array) => Promise<void> | void
}

class LaunchFailure extends Error {
  constructor(
    readonly exitCode: number,
    message: string
  ) {
    super(message)
  }
}

async function launch(runtime: LaunchAgentRuntime, args: string[]): Promise<void> {
  const result = await runtime.run(["/bin/launchctl", ...args])
  if (result.exitCode === 0) return
  const diagnostic = (result.stderr || result.stdout)
    .trim()
    .split("\n")
    .filter((line) => line.trim() !== "Try re-running the command as root for richer errors.")
    .join("\n")
  const guidance =
    args[0] === "bootstrap"
      ? "\nExit 5 alone does not establish a sandbox restriction. Use the normal platform approval flow for this exact command when justified; do not run as root or bypass a denial."
      : ""
  throw new LaunchFailure(
    result.exitCode,
    `launchctl ${args.slice(0, 2).join(" ")} failed (exit ${result.exitCode}): ${diagnostic}${guidance}`
  )
}

async function waitForExit(path: string, seconds: number, signal?: AbortSignal) {
  const deadline = performance.now() + seconds * 1000
  while (true) {
    const file = Bun.file(path)
    if (await file.exists()) {
      const raw = (await file.text()).trim()
      const exitCode = Number(raw)
      if (!/^\d+$/.test(raw) || !Number.isInteger(exitCode) || exitCode > 255)
        throw new Error("SwizBoomerang received an invalid exit status")
      return { exitCode, timedOut: false, interrupted: false }
    }
    if (signal?.aborted)
      return {
        exitCode: signal.reason === "SIGTERM" ? 143 : 130,
        timedOut: false,
        interrupted: true,
      }
    if (performance.now() >= deadline) return { exitCode: 124, timedOut: true, interrupted: false }
    await Bun.sleep(Math.min(100, Math.max(1, deadline - performance.now())))
  }
}

async function captureOutput(
  path: string,
  stream: "stdout" | "stderr",
  output: RunOptions["output"]
) {
  const file = Bun.file(path)
  if (!(await file.exists())) return { text: "", truncated: false }
  if (output) for await (const chunk of file.stream()) await output(stream, chunk)
  return {
    text: await file.slice(0, BOOMERANG_OUTPUT_LIMIT).text(),
    truncated: file.size > BOOMERANG_OUTPUT_LIMIT,
  }
}

async function cleanupAgent(
  label: string,
  runtime: LaunchAgentRuntime
): Promise<BoomerangReceipt["cleanup"]> {
  const before = await inspectGuiLaunchAgent(label, runtime)
  if (!before.loaded) return "not-loaded"
  await launch(runtime, ["bootout", before.target])
  if ((await inspectGuiLaunchAgent(label, runtime)).loaded)
    throw new Error(`Temporary service remains loaded: ${before.target}`)
  return "unloaded"
}

async function validateExecution(request: BoomerangRequest, options: RunOptions, uid: number) {
  if ((options.platform ?? process.platform) !== "darwin")
    throw new Error("SwizBoomerang requires macOS launchd")
  if (!Number.isInteger(uid) || uid <= 0)
    throw new Error("Run SwizBoomerang as the logged-in user, not root")
  if (!(await stat(request.cwd)).isDirectory())
    throw new Error("Working directory is not a directory")
  if (!(await stat(request.command[0]!)).isFile())
    throw new Error("Executable is not a regular file")
  await access(request.command[0]!, constants.X_OK)
  const command = [
    ...Object.entries(request.env).map(([key, value]) => `${key}=${quotePosixShellArg(value)}`),
    ...request.command.map(quotePosixShellArg),
  ].join(" ")
  const violation = findInstallWithoutRegistry(command)
  if (violation)
    throw new Error(
      `Blocked ${violation.command}: prefer offline installs or compatible ditto first; otherwise specify an authorized command-scoped registry. SwizBoomerang preserves the install guard.`
    )
}

function initialReceipt(request: BoomerangRequest, service: string): BoomerangReceipt {
  return {
    requestId: request.requestId,
    cwd: request.cwd,
    command: request.command,
    service,
    exitCode: 1,
    commandExitCode: null,
    started: false,
    timedOut: false,
    interrupted: false,
    cleanup: "not-loaded",
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  }
}

async function executeAgent(
  request: BoomerangRequest,
  work: string,
  result: BoomerangReceipt,
  options: RunOptions,
  runtime: LaunchAgentRuntime
) {
  const label = result.service.split("/").at(-1)!
  const statusPath = join(work, "exit-status")
  const plist = join(work, "agent.plist")
  await Bun.write(
    plist,
    renderLaunchAgentPlist({
      Label: label,
      ProgramArguments: [
        "/bin/sh",
        "-c",
        BOOMERANG_WRAPPER,
        "swiz-boomerang",
        statusPath,
        ...request.command,
      ],
      WorkingDirectory: request.cwd,
      EnvironmentVariables: request.env,
      StandardOutPath: join(work, "stdout.log"),
      StandardErrorPath: join(work, "stderr.log"),
      RunAtLoad: false,
      KeepAlive: false,
      ProcessType: "Interactive",
      LimitLoadToSessionType: "Aqua",
      ExitTimeOut: 5,
    }),
    { mode: 0o600 }
  )
  await chmod(plist, 0o600)
  if (options.signal?.aborted) {
    result.interrupted = true
    result.exitCode = options.signal.reason === "SIGTERM" ? 143 : 130
    return
  }
  await launch(runtime, ["bootstrap", `gui/${runtime.getUid()}`, plist])
  if (options.signal?.aborted) {
    result.interrupted = true
    result.exitCode = options.signal.reason === "SIGTERM" ? 143 : 130
    return
  }
  await launch(runtime, ["kickstart", result.service])
  result.started = true
  const outcome = await waitForExit(statusPath, request.timeoutSeconds, options.signal)
  Object.assign(result, outcome)
  if (!outcome.timedOut && !outcome.interrupted) result.commandExitCode = outcome.exitCode
}

async function finishAgent(
  work: string,
  result: BoomerangReceipt,
  options: RunOptions,
  runtime: LaunchAgentRuntime
) {
  try {
    const cleanup = await cleanupAgent(result.service.split("/").at(-1)!, runtime)
    result.cleanup = cleanup === "not-loaded" && result.started ? "unloaded" : cleanup
  } catch (error) {
    result.cleanup = "failed"
    result.error = [result.error, `Cleanup failed: ${String(error)}`].filter(Boolean).join("\n")
    if (result.exitCode === 0) result.exitCode = 1
  }
  try {
    const [stdout, stderr] = await Promise.all([
      captureOutput(join(work, "stdout.log"), "stdout", options.output),
      captureOutput(join(work, "stderr.log"), "stderr", options.output),
    ])
    result.stdout = stdout.text
    result.stderr = stderr.text
    result.stdoutTruncated = stdout.truncated
    result.stderrTruncated = stderr.truncated
  } catch (error) {
    result.error = [result.error, `Output collection failed: ${String(error)}`]
      .filter(Boolean)
      .join("\n")
    if (result.exitCode === 0) result.exitCode = 1
  }
}

async function ensureRetryableRequest(request: BoomerangRequest, root: string, uid: number) {
  const previous = await readBoomerangReceipt(request.requestId, request.cwd, root, uid)
  if (previous && (previous.started || previous.cleanup !== "not-loaded"))
    throw new Error(
      "This SwizBoomerang request already executed; collect its receipt instead of replaying it"
    )
}

async function runAttempt(
  request: BoomerangRequest,
  work: string,
  options: RunOptions,
  runtime: LaunchAgentRuntime
): Promise<BoomerangReceipt> {
  const result = initialReceipt(
    request,
    `gui/${runtime.getUid()}/com.swiz.boomerang.${crypto.randomUUID()}`
  )
  try {
    await executeAgent(request, work, result, options, runtime)
  } catch (error) {
    result.exitCode = error instanceof LaunchFailure ? error.exitCode : 1
    result.error = error instanceof Error ? error.message : String(error)
  } finally {
    await finishAgent(work, result, options, runtime)
  }
  return result
}

async function publishReceipt(root: string, work: string, result: BoomerangReceipt): Promise<void> {
  if (result.cleanup === "failed") result.retainedDirectory = work
  const receipt = join(work, "receipt.json")
  await Bun.write(receipt, JSON.stringify(result), { mode: 0o600 })
  await chmod(receipt, 0o600)
  await rename(receipt, join(root, `${result.requestId}.json`))
}

/** Only the native CLI calls this after its ordinary sandbox/approval boundary. */
export async function runBoomerang(
  rawRequest: BoomerangRequest,
  options: RunOptions = {}
): Promise<BoomerangReceipt> {
  const request = boomerangRequestSchema.parse(rawRequest)
  request.cwd = await realpath(request.cwd)
  const runtime = options.runtime ?? launchAgentRuntime
  const uid = options.runtime ? runtime.getUid() : boomerangUid()
  await validateExecution(request, options, uid)
  const root = options.root ?? swizBoomerangRoot(uid)
  await ensureBoomerangRoot(root, uid)
  const lock = join(root, `${request.requestId}.lock`)
  await mkdir(lock, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST")
      throw new Error(
        "This SwizBoomerang request is already running; inspect its native terminal call instead of retrying"
      )
    throw error
  })
  let retainLock = false
  try {
    await ensureRetryableRequest(request, root, uid)
    const work = await mkdtemp(join(root, `${request.requestId}-`))
    // If execution occurs but receipt persistence fails, keep the lock: a retry could repeat effects.
    retainLock = true
    const result = await runAttempt(request, work, options, runtime)
    await publishReceipt(root, work, result)
    retainLock = false
    if (result.cleanup !== "failed") await rm(work, { recursive: true, force: true })
    return result
  } finally {
    if (!retainLock) await rm(lock, { recursive: true, force: true })
  }
}
