/** Bounded, secret-free diagnostics for one identity verification operation. */
import { AsyncLocalStorage } from "node:async_hooks"
import { basename } from "node:path"
import type { SpawnWithTimeoutResult } from "./utils/process-utils.ts"

interface CommandTiming {
  operation: string
  startedMs: number
  durationMs: number
  startKind: "spawn" | "request"
  startDelayMs?: number
  status: string
}

interface IdentityTiming {
  started: number
  lastTick: number
  maxLagMs: number
  steps: CommandTiming[]
}

const timings = new AsyncLocalStorage<IdentityTiming>()
const SAMPLE_MS = 50
const MAX_STEPS = 40
const CONFIG_KEYS = new Set([
  "extensions.worktreeConfig",
  "gpg.format",
  "user.signingkey",
  "gpg.openpgp.program",
  "gpg.program",
  "commit.gpgsign",
])

function gitOperationName(args: string[]): string {
  if (args.includes("config")) {
    const key = args.find((arg) => CONFIG_KEYS.has(arg))
    return `git config ${key ?? "credentials"}`
  }
  for (const command of ["remote", "var", "rev-parse", "cat-file", "verify-commit"])
    if (args.includes(command)) return `git ${command}`
  return "git"
}

/** Never include arbitrary arguments, paths, environment, stdin or command output. */
function operationName(args: string[]): string {
  const program = basename(args[0] ?? "")
  if (program === "git") return gitOperationName(args)
  if (program === "gh") {
    if (args[1] === "auth") return "gh auth"
    if (args.some((arg) => arg.includes("gpg_keys"))) return "gh API signing keys"
    if (args.some((arg) => arg.startsWith("user/emails"))) return "gh API emails"
    return "gh API identity"
  }
  if (program === "ssh") return "ssh host resolution"
  return "signing program"
}

export async function withIdentityTiming<T>(action: () => Promise<T>): Promise<T> {
  const started = performance.now()
  const timing: IdentityTiming = { started, lastTick: started, maxLagMs: 0, steps: [] }
  const timer = setInterval(() => {
    const now = performance.now()
    timing.maxLagMs = Math.max(timing.maxLagMs, now - timing.lastTick - SAMPLE_MS)
    timing.lastTick = now
  }, SAMPLE_MS)
  try {
    return await timings.run(timing, action)
  } finally {
    clearInterval(timer)
  }
}

export async function timeIdentityCommand(
  args: string[],
  action: (onStart?: () => void) => Promise<SpawnWithTimeoutResult>,
  startKind: CommandTiming["startKind"] = "spawn"
): Promise<SpawnWithTimeoutResult> {
  const timing = timings.getStore()
  if (!timing) return action()
  const started = performance.now()
  const step: CommandTiming = {
    operation: operationName(args),
    startKind,
    startedMs: started - timing.started,
    durationMs: 0,
    status: "error",
  }
  timing.steps.push(step)
  if (timing.steps.length > MAX_STEPS) timing.steps.shift()
  try {
    const result = await action(() => {
      step.startDelayMs ??= performance.now() - started
    })
    step.status = result.aborted
      ? "aborted"
      : result.timedOut
        ? "timeout"
        : result.exitCode === 0
          ? "ok"
          : "nonzero"
    return result
  } catch (error) {
    if (error instanceof Error && error.name === "GithubIdentityTimeout") step.status = "timeout"
    throw error
  } finally {
    step.durationMs = performance.now() - started
  }
}

export function identityTimingSummary(): string {
  const timing = timings.getStore()
  if (!timing) return ""
  const now = performance.now()
  const lag = Math.max(timing.maxLagMs, now - timing.lastTick - SAMPLE_MS)
  const slowest = [...timing.steps].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5)
  const selected = [...new Set([...slowest, ...timing.steps.slice(-2)])].sort(
    (a, b) => a.startedMs - b.startedMs
  )
  const steps = selected.map(
    (step) =>
      `${step.operation} at +${Math.round(step.startedMs)}ms took ${Math.round(step.durationMs)}ms (${step.startKind} ${step.startDelayMs === undefined ? "not started" : `${Math.round(step.startDelayMs)}ms`}, ${step.status})`
  )
  return `Identity timing: total ${Math.round(now - timing.started)}ms; maximum event-loop lag ${Math.round(lag)}ms; slowest/recent operations: ${steps.join("; ")}.`
}
