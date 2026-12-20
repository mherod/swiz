import { gitInvocationDirectory } from "./git-invocation.ts"
import {
  hasPushForceOption,
  parseGitInvocationTokens,
  splitShellSegments,
} from "./shell-patterns.ts"

const takesValue = new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"])

/** Preserve the option separator and skip flag values, including values that look like flags. */
export function pushArguments(args: string[]): {
  remote?: string
  refs: string[]
  force: boolean
  dryRun: boolean
  deletion: boolean
  flags: string[]
} {
  const flags: string[] = []
  const operands: string[] = []
  let remote: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--") {
      operands.push(...args.slice(i + 1))
      break
    }
    if (!arg.startsWith("-")) operands.push(arg)
    else if (arg === "--repo") remote = args[++i]
    else if (arg.startsWith("--repo=")) remote = arg.slice(7)
    else if (takesValue.has(arg)) i++
    else if (!arg.startsWith("-o")) flags.push(arg)
  }
  const refs = remote === undefined ? operands.slice(1) : operands
  return {
    remote: remote ?? operands[0],
    refs,
    flags,
    force: hasPushForceOption(flags),
    dryRun: flags.some((arg) => /^--dry-run$|^-[^-]*n/.test(arg)),
    deletion: flags.some((arg) => /^--delete$|^-[^-]*d/.test(arg)),
  }
}

export interface PushInvocation {
  cwd: string
  args: string[]
}

/** The delivery commands run the policy once themselves, immediately before spawning Git. */
export async function gitPushInvocations(command: string, cwd: string): Promise<PushInvocation[]> {
  const pushes: PushInvocation[] = []
  for (const segment of splitShellSegments(command)) {
    const invocation = parseGitInvocationTokens(segment)
    if (invocation?.subcommand !== "push") continue
    const target = await gitInvocationDirectory(invocation.globalArgs, cwd)
    if (target) pushes.push({ cwd: target, args: invocation.args })
  }
  return pushes
}

export function usesPushCooldown(args: string[]): boolean {
  const { force, dryRun } = pushArguments(args)
  return !force && !dryRun
}

export function pushDestination(refspec: string): string {
  const destination = refspec.slice(refspec.lastIndexOf(":") + 1)
  return destination.replace(/^\+?(?:refs\/heads\/)?/, "")
}
