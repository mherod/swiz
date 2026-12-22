import { resolve } from "node:path"
import { getGitClient } from "../git/client.ts"
import { resolveGitPaths } from "../git-helpers.ts"
import { type ProjectSwizSettings, readProjectSettings } from "../settings.ts"
import { gitCheckoutRefExists, resolveGitRepository, worktreeCheckoutRef } from "./git-checkout.ts"
import { checkoutPath, inspectWorktreeRemoval, realCheckoutPath } from "./git-worktree-target.ts"
import { type ParsedGitInvocationTokens, parseGitArgv } from "./shell-patterns.ts"
import { disabledWorktreeGuidance, trunkModeGuidance } from "./trunk-mode-guidance.ts"

export interface TrunkModeWorktreeCreationRuntime {
  readProjectSettings(cwd: string): Promise<ProjectSwizSettings | null>
  resolveRepository: typeof resolveGitRepository
  refExists: typeof gitCheckoutRefExists
}

export async function resolveWorktreeRepository(
  invocation: ParsedGitInvocationTokens,
  cwd: string
): Promise<string | null> {
  const target = await resolveGitRepository(invocation, cwd)
  const globals = invocation.globalArgs
  if (!target || !globals.some((arg) => /^--(?:git-dir|work-tree)(?:=|$)/.test(arg))) return target

  // With --git-dir, Git can report the caller as its top level even when the
  // metadata belongs to a different project. Never borrow the caller's opt-in.
  const paths = await resolveGitPaths(target)
  if (paths?.workTree !== target) return null
  const dir = await getGitClient().run([...globals, "rev-parse", "--absolute-git-dir"], { cwd })
  return dir.exitCode === 0 && dir.stdout.trimEnd() === resolve(target, paths.gitDir)
    ? target
    : null
}

const defaultRuntime: TrunkModeWorktreeCreationRuntime = {
  readProjectSettings: (cwd) => readProjectSettings(cwd, { strict: true }),
  resolveRepository: resolveWorktreeRepository,
  refExists: gitCheckoutRefExists,
}

export interface WorktreeRequest {
  invocation: ParsedGitInvocationTokens
  cwd: string | null
  earlierWrite?: boolean
  wrapped?: boolean
}

interface WorktreeDenial {
  reason: string
  summary: string
}

function denyRemoval(reason: string): WorktreeDenial {
  return {
    reason: `${reason}\nPreview cleanup from the primary checkout with swiz worktree remove <path>.`,
    summary: `Git worktree removal blocked. ${reason}`,
  }
}

function literalPath(value: string): boolean {
  return !/^[~=]|[$`*?[{}]/.test(value)
}

/** Resolve -C relative to the previous working directory, including subdirectories. */
async function removalDirectory(cwd: string, globals: string[]): Promise<string | null> {
  let directory = await realCheckoutPath(cwd)
  for (let i = 0; i < globals.length; i++) {
    const arg = globals[i]!
    if (arg === "-C") {
      const dir = globals[++i]
      if (dir === undefined || !literalPath(dir)) return null
      directory = await realCheckoutPath(checkoutPath(directory, dir))
    } else if (arg === "-c") {
      // Never forward command-supplied configuration to a pre-execution Git probe.
      if (!/^(?:advice|color|pager)\./i.test(globals[++i] ?? "")) return null
    } else if (!["--no-pager", "-P", "--no-optional-locks", "--no-replace-objects"].includes(arg)) {
      return null
    }
  }
  return directory
}

function removalArgument(args: string[]): string | null {
  let index = args[0] === "--no-force" ? 1 : 0
  const positional = args[index] === "--"
  if (positional) index++
  const path = args[index]
  if (!path || index + 1 !== args.length || (!positional && path.startsWith("-"))) return null
  return literalPath(path) ? path : null
}

async function checkRemoval({ invocation, cwd, earlierWrite }: WorktreeRequest) {
  const args = invocation.args.slice(1)
  if (args.length === 1 && ["-h", "--help"].includes(args[0]!)) return null
  if (earlierWrite)
    return denyRemoval(
      "Run git worktree remove separately so Swiz can check the checkout after earlier commands finish."
    )
  const path = removalArgument(args)
  if (!path) return denyRemoval("Use one literal linked checkout path without --force or -f.")
  if (!cwd) return denyRemoval("Cannot verify the command's working directory.")
  try {
    const directory = await removalDirectory(cwd, invocation.globalArgs)
    if (!directory)
      return denyRemoval("Cannot verify the repository. Use a literal git -C directory.")
    await inspectWorktreeRemoval(directory, path, { gitCaller: cwd })
    return null
  } catch (error) {
    return denyRemoval(
      error instanceof Error ? error.message : "Could not verify the linked checkout."
    )
  }
}

function denyTrunkWorktreeCreation(project: ProjectSwizSettings): WorktreeDenial {
  const guidance = trunkModeGuidance(project.defaultBranch, project.allowWorktrees)
  return {
    summary: guidance.summary,
    reason:
      `Trunk mode requires an explicit, verified existing ref; no git worktree was created.\n\n` +
      guidance.workflow +
      `\n\n` +
      `Run these commands in the target repository (preserve any git -C options). ` +
      `Branch creation/reset, forced worktrees and implicit ref guessing remain blocked.`,
  }
}

async function checkCreation(
  invocation: ParsedGitInvocationTokens,
  cwd: string,
  runtime: TrunkModeWorktreeCreationRuntime
): Promise<WorktreeDenial | null> {
  const target = await runtime.resolveRepository(invocation, cwd)
  const project = target ? await runtime.readProjectSettings(target) : null
  if (!project?.allowWorktrees) return disabledWorktreeGuidance()
  if (!project.trunkMode) return null
  const ref = worktreeCheckoutRef(invocation.args.slice(1))
  if (ref && (await runtime.refExists(invocation, cwd, ref))) return null
  return denyTrunkWorktreeCreation(project)
}

async function checkRequests(
  requests: WorktreeRequest[],
  runtime: TrunkModeWorktreeCreationRuntime
): Promise<WorktreeDenial | null> {
  for (const request of requests) {
    const { invocation, cwd } = request
    if (request.wrapped)
      return {
        reason:
          "Invoke git directly without a wrapper or environment prefix so Swiz can verify the worktree.",
        summary: "Cannot verify a wrapped Git worktree change.",
      }
    const denial =
      invocation.args[0] === "remove"
        ? await checkRemoval(request)
        : cwd === null
          ? disabledWorktreeGuidance()
          : await checkCreation(invocation, cwd, runtime)
    if (denial) return denial
  }
  return null
}

/** The hook checks a whole command. The sourced shell checks each invocation at execution time. */
export async function checkWorktreeRequests(
  requests: WorktreeRequest[],
  runtime: Partial<TrunkModeWorktreeCreationRuntime> = {}
): Promise<WorktreeDenial | null> {
  const checks = checkRequests(requests, { ...defaultRuntime, ...runtime })
  if (!requests.some(({ invocation }) => invocation.args[0] === "remove")) return await checks

  // Return a denial before the dispatcher drops a timed-out hook's result.
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<WorktreeDenial>((done) => {
    timer = setTimeout(() => done(denyRemoval("Worktree safety checks timed out.")), 4_000)
  })
  return await Promise.race([checks, timeout]).finally(() => clearTimeout(timer))
}

// The Git client strips repository overrides from probes. Never authorize a different
// repository or index from the one that the shell would pass to native Git.
const targetOverrides = [
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CONFIG_PARAMETERS",
]

/** Name the variable that can redirect Git, so a refusal can say what to unset. */
export function gitTargetOverride(): string | undefined {
  const direct = targetOverrides.find((key) => process.env[key] !== undefined)
  if (direct) return direct
  // Codex supplies credential helpers via GIT_CONFIG_COUNT. Those don't redirect a checkout.
  return Object.entries(process.env).find(
    ([key, value]) =>
      /^GIT_CONFIG_KEY_\d+$/.test(key) &&
      /^(?:core\.(?:worktree|bare)$|include(?:if)?\.)/i.test(value ?? "")
  )?.[0]
}

export function overridesGitTarget(): boolean {
  return gitTargetOverride() !== undefined
}

async function runShellPolicy(): Promise<void> {
  const invocation = parseGitArgv(process.argv.slice(2))
  if (
    invocation?.subcommand !== "worktree" ||
    !["add", "remove"].includes(invocation.args[0] ?? "")
  )
    throw new Error("Expected a Git worktree change.")
  const wrapped = overridesGitTarget()
  const denial = await checkWorktreeRequests([{ invocation, cwd: process.cwd(), wrapped }])
  process.stdout.write(denial ? `deny:${denial.reason}` : "allow")
}

if (import.meta.main) {
  void runShellPolicy().catch(() => {
    process.exitCode = 1
  })
}
