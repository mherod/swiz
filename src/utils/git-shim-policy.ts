/** Evaluate the original Git argv. No shell parsing or fabricated agent session. */
import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import { isProhibitedAttributionLine } from "../../hooks/commitmsg-scrub-coauthors.ts"
import { stagedSnapshotProblem } from "../../hooks/precommit-staged-validation.ts"
import {
  detectIntegrationBase,
  usesMainAsBase,
} from "../../hooks/pretooluse-gitflow-integration-base-gate.ts"
import { resolveGitPaths } from "../git-helpers.ts"
import { commitIdentityProblem } from "../git-identity.ts"
import { stagedRemovalProblem } from "../peer-staged-paths.ts"
import { readProjectSettings } from "../settings.ts"
import { gitInvocationDirectory } from "./git-invocation.ts"
import { isPermittedRestoreExtraction, restoreTargets } from "./git-restore-policy.ts"
import { trunkBranchChange } from "./git-utils.ts"
import {
  gitTargetOverride,
  overridesGitTarget,
  resolveWorktreeRepository,
} from "./git-worktree-policy.ts"
import {
  commitAttribution,
  hasTrailerOption,
  inlineCommitMessages,
  type ParsedGitInvocationTokens,
  parseGitArgv,
} from "./shell-patterns.ts"
import { trunkModeGuidance } from "./trunk-mode-guidance.ts"

async function fileMessage(args: string[], directory: string): Promise<string> {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--") break
    if (["-m", "--message", "--author", "-C", "-c"].includes(arg)) {
      i++
      continue
    }
    const name = ["-F", "--file"].includes(arg)
      ? args[++i]
      : arg.match(/^(?:-F|--file=)(.+)$/s)?.[1]
    if (!name || name === "-") continue
    const path = resolve(directory, name)
    // Never consume Git's stdin or a pipe while inspecting the message.
    if ((await stat(path).catch(() => null))?.isFile()) return Bun.file(path).text()
  }
  return ""
}

async function commitProblem(
  invocation: ParsedGitInvocationTokens,
  directory: string,
  root?: string
): Promise<string | null> {
  const { args, globalArgs } = invocation
  const message = [...inlineCommitMessages(args), await fileMessage(args, directory)].join("\n\n")
  const attribution = commitAttribution(message)
  if (attribution === "co-author") return "Co-authored commits are blocked."
  if (attribution === "claude-code")
    return "AI-generation signatures in commit messages are blocked."
  if (message.split(/\r?\n/).some(isProhibitedAttributionLine))
    return "Remove prohibited attribution from the commit message."
  const problem = await commitIdentityProblem(globalArgs, root ?? directory)
  return problem ?? (root ? await stagedSnapshotProblem(root) : null)
}

async function checkIdentity(argv: string[], cwd: string): Promise<string | null> {
  const { gitInvocation, identityHookSignal, identityRecovery } = await import(
    "../github-hook-identity.ts"
  )
  const { isGithubIncidentError } = await import("../github-incident.ts")
  const { checkTarget } = await import("../../hooks/pretooluse-github-identity.ts")
  let target: ReturnType<typeof gitInvocation> = null
  try {
    target = gitInvocation(["git", ...argv], { cwd, env: process.env })
    if (target) await checkTarget(target, identityHookSignal())
    return null
  } catch (error) {
    if (isGithubIncidentError(error)) {
      process.stderr.write(
        "swiz: GitHub verification is unavailable. Local Git checks remain active.\n"
      )
      return null
    }
    return identityRecovery(
      error instanceof Error ? error : new Error("Could not verify Git identity."),
      target?.transport
    )
  }
}

async function branchProblem(
  invocation: ParsedGitInvocationTokens,
  cwd: string,
  root: string
): Promise<string | null> {
  const settings = await readProjectSettings(root, { strict: true })
  if (settings?.trunkMode) {
    if (!(await trunkBranchChange(invocation, cwd))) return null
    return trunkModeGuidance(settings.defaultBranch).summary
  }
  if (!(await usesMainAsBase(invocation, cwd))) return null
  const branch = await detectIntegrationBase(root)
  return branch ? `Use origin/${branch} as the integration base for feature work.` : null
}

async function checkLocal(
  invocation: ParsedGitInvocationTokens,
  directory: string,
  root?: string
): Promise<string | null> {
  const { subcommand, args } = invocation
  if (hasTrailerOption(args))
    return "The --trailer option is blocked. Write the commit message directly."
  if (subcommand === "push" && root) return pushPolicy(root, args, false)
  if (subcommand === "commit") return commitProblem(invocation, directory, root)
  if (subcommand === "rm") return stagedRemovalProblem(args, directory)
  if (
    subcommand === "restore" &&
    !(await isPermittedRestoreExtraction(restoreTargets(args, directory)))
  )
    return "Do not use `git restore` on populated or uncertain paths. To recover a file, move it to Trash first, then restore its clean revision in separate commands."
  return null
}

async function verifiedLocation(invocation: ParsedGitInvocationTokens, cwd: string) {
  const { globalArgs } = invocation
  const directory = await gitInvocationDirectory(globalArgs, cwd)
  if (!directory || overridesGitTarget()) return null
  if (
    globalArgs.some((arg) =>
      /^(?:-c|--config-env=)?(?:core\.(?:worktree|bare)|include(?:if)?\..+)=/i.test(arg)
    )
  )
    return null
  const root = (await resolveGitPaths(directory))?.workTree
  if (globalArgs.some((arg) => /^--(?:git-dir|work-tree)(?:=|$)/.test(arg))) {
    if (!root || (await resolveWorktreeRepository(invocation, cwd)) !== root) return null
  }
  return { directory, root }
}

async function pushPolicy(root: string, args: string[], after: boolean): Promise<string | null> {
  const { usesPushCooldown } = await import("./git-push-target.ts")
  if (usesPushCooldown(args)) {
    const { resolveProjectIdentity } = await import("../project-identity.ts")
    const { swizPushCooldownSentinelPath } = await import("../temp-paths.ts")
    const { checkCooldown, pushCooldownMs, recordSuccessfulPush } = await import(
      "../push-cooldown-state.ts"
    )
    const { repoKey } = await resolveProjectIdentity(root)
    const path = swizPushCooldownSentinelPath(repoKey)
    if (after) {
      await recordSuccessfulPush(path)
      return null
    }
    const { readSwizSettings } = await import("../settings.ts")
    const result = await checkCooldown(
      path,
      pushCooldownMs((await readSwizSettings()).pushCooldownMinutes)
    )
    if (result.blocked) return result.message!
  }
  if (after) return null
  const { inspectOutgoingPush } = await import("./git-push-policy.ts")
  const result = await inspectOutgoingPush(root, args)
  for (const warning of result.warnings) process.stderr.write(`swiz: ${warning}\n`)
  return result.denial ?? null
}

/**
 * Skills read the branch while they load, and the loader can set Git variables.
 * A lookup changes nothing, so it needs no verified checkout. Any other argument,
 * including a name, falls through to the full checks.
 */
function readsBranches({ subcommand, args }: ParsedGitInvocationTokens): boolean {
  return (
    subcommand === "branch" &&
    args.every((arg) =>
      /^(?:--show-current|--list|--all|--remotes|--verbose|--no-color|-[alrv]|-vv|--(?:format|sort)=.*)$/s.test(
        arg
      )
    )
  )
}

function unverifiedLocation(): string {
  const name = gitTargetOverride()
  return name
    ? `deny:${name} is set, so Swiz cannot verify which checkout this changes. Unset it and retry.`
    : "deny:Use git -C to select a single verified worktree."
}

async function decide(argv: string[], project: string): Promise<string> {
  const invocation = parseGitArgv(argv)
  if (!invocation) throw new Error("Expected a Git operation")
  if (readsBranches(invocation)) return "allow"
  const { subcommand } = invocation
  const cwd = process.cwd()
  const location = await verifiedLocation(invocation, cwd)
  if (!location) return unverifiedLocation()
  const { directory, root } = location
  const problem = await checkLocal(invocation, directory, root)
  if (problem) return `deny:${problem}`
  if (["branch", "checkout", "switch", "pull", "fetch"].includes(subcommand)) {
    const reason = await branchProblem(invocation, cwd, root ?? project)
    if (reason) return `guard:${reason}`
  }
  if (["commit", "push", "pull", "fetch", "ls-remote"].includes(subcommand)) {
    const identity = await checkIdentity(argv, cwd)
    if (identity) return `deny:${identity}`
  }
  return "allow"
}

if (import.meta.main) {
  const run =
    process.argv[2] === "after-push"
      ? pushPolicy(process.argv[3]!, process.argv.slice(4), true).then(() => "")
      : decide(process.argv.slice(3), process.argv[2]!)
  void run
    .then((result) => process.stdout.write(result))
    .catch(() => {
      process.exitCode = 1
    })
}
