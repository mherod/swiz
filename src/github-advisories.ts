import { AsyncLocalStorage } from "node:async_hooks"
import { basename } from "node:path"
import { getGhCallWindowStats } from "./gh-call-window.ts"
import { isGithubLookupUnavailable, withGithubIncidents } from "./github-incident.ts"
import type { StopHookInput, ToolHookInput } from "./schemas.ts"
import { getRecentBashCommandsUsedForCurrentSession } from "./transcript-summary.ts"
import { shellInvocations } from "./utils/dependency-commands.ts"
import { gitDeliveryCommand } from "./utils/git-delivery-command.ts"
import { isJsonLikeRecord } from "./utils/hook-json-helpers.ts"

// These hooks only supply hosted issue/PR advice. Publication, signing, branch
// protection, local worktree checks and mixed checklists do not belong here.
export const githubAdviceHooks = new Set([
  "posttooluse-pr-context",
  "posttooluse-pr-changes-context",
  "posttooluse-pr-create-refine",
  "posttooluse-push-autosteer-issue",
  "stop-dependabot-prs",
  "stop-personal-repo-issues",
  "stop-pr-changes-requested",
  "stop-pr-description",
  "stop-pr-feedback",
])

type AdviceMode = "offline" | "online"
function launcherMode(args: string[]): AdviceMode | undefined {
  const [action, subcommand, ...flags] = args
  if (action === "gh") return "online"
  const signs =
    (action === "signing" && subcommand === "postflight") ||
    (action === "commit" && subcommand === "stage")
  if (signs && flags.includes("--offline")) return "offline"
  return undefined
}

function cliMode(executable: string, args: string[]): AdviceMode | undefined {
  if (executable === "swiz" && ["gh", "issue", "ci-wait"].includes(args[1] ?? "")) {
    return args[2] === "--enable-offline-signing" ? "offline" : "online"
  }
  if (executable === "gh" && args[1] !== "auth") return "online"
  return undefined
}

function commandMode(args: string[]): AdviceMode | undefined {
  const delivery = gitDeliveryCommand(args)
  if (delivery) return delivery.offline ? "offline" : "online"
  const executable = basename(args[0] ?? "")
  const script = ["sh", "bash"].includes(executable) ? 1 : 0
  if (basename(args[script] ?? "") === "github-delivery.sh")
    return launcherMode(args.slice(script + 1))
  return cliMode(executable, args)
}

function lastMode(command: string): AdviceMode | undefined {
  for (const { args } of shellInvocations(command).reverse()) {
    const mode = commandMode(args)
    if (mode) return mode
  }
  return undefined
}

/** Only optional advice follows the latest explicit mode in this session's recent commands. */
export async function deferGithubAdvice(input: StopHookInput | ToolHookInput): Promise<boolean> {
  if (getGhCallWindowStats().remaining === 0) return true
  const command = isJsonLikeRecord(input.tool_input) ? input.tool_input.command : undefined
  const current = typeof command === "string" ? lastMode(command) : undefined
  if (current) return current === "offline"
  const commands = await getRecentBashCommandsUsedForCurrentSession(input)
  for (let index = commands.length - 1; index >= 0; index--) {
    const mode = lastMode(commands[index]!)
    if (mode) return mode === "offline"
  }
  return false
}

export function deferGithubAdviceHook<T>(name: string, input: T): false | Promise<boolean> {
  return githubAdviceHooks.has(name) && isJsonLikeRecord(input) && deferGithubAdvice(input)
}

export const deferredGithubCheck = Symbol("GitHub check deferred")
const advice = new AsyncLocalStorage<{ unavailable: boolean }>()

/** A failed hosted query can return an empty fallback for its existing callers. */
export function noteUnavailableGithubAdvice(): void {
  const scope = advice.getStore()
  if (scope) scope.unavailable = true
}

/** Keep an optional read's cooldown out of the surrounding mandatory local checks. */
export async function optionalGithubCheck<T>(
  read: () => Promise<T>
): Promise<T | typeof deferredGithubCheck> {
  if (getGhCallWindowStats().remaining === 0) return deferredGithubCheck
  try {
    const scope = { unavailable: false }
    const result = await advice.run(scope, () => withGithubIncidents(read))
    return scope.unavailable ? deferredGithubCheck : result
  } catch (error) {
    if (isGithubLookupUnavailable(error)) return deferredGithubCheck
    throw error
  }
}
