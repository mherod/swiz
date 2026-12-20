#!/usr/bin/env bun

// PostToolUse hook: Write the push-cooldown sentinel after a git push executes.
//
// This is the write-side of the push-cooldown pair:
//   pretooluse-push-cooldown.ts  — reads sentinel, blocks if within 60s
//   posttooluse-push-cooldown.ts — writes sentinel after push completes
//
// By writing the sentinel here (PostToolUse) rather than in PreToolUse, only
// pushes that actually execute (i.e. weren't blocked by a subsequent hook)
// arm the cooldown. Blocked pushes no longer trigger a false cooldown.
//
// Background pushes are detected and skipped — their sentinel is not written
// until the background task completes; the cooldown is handled by the
// pretooluse hook reading the stale sentinel.

import { resolveProjectIdentity } from "../src/project-identity.ts"
import { recordSuccessfulPush } from "../src/push-cooldown-state.ts"
import type { SwizHook, SwizHookOutput } from "../src/SwizHook.ts"
import { runSwizHookAsMain } from "../src/SwizHook.ts"
import type { PostToolHookInput } from "../src/schemas.ts"
import { swizPushCooldownSentinelPath } from "../src/temp-paths.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import { gitPushInvocations, usesPushCooldown } from "../src/utils/git-push-target.ts"

function getEligibleCommand(hookInput: PostToolHookInput): string | null {
  if (!hookInput.tool_name || !isShellTool(hookInput.tool_name)) return null

  const command = String(hookInput.tool_input?.command ?? "")
  if (!command.includes("push")) return null

  return command
}

function isBackgroundPush(hookInput: PostToolHookInput, command: string): boolean {
  return (
    hookInput.tool_input?.run_in_background === true ||
    /\s+&\s*$|\s+&\s/.test(command) ||
    (typeof hookInput.tool_response === "string" &&
      /running in background|background task/i.test(hookInput.tool_response))
  )
}

/**
 * git's own rejection line. A piped push (`git push … | tail`) can exit 0 even
 * when git refused, so the tool call still reaches PostToolUse; a rejected
 * push delivered nothing and must not arm the cooldown.
 */
const REJECTED_PUSH_RE = /error: failed to push some refs|! \[(?:remote )?rejected\]/

function pushWasRejected(hookInput: PostToolHookInput): boolean {
  const response = hookInput.tool_response
  if (response && typeof response === "object") {
    const data = response as Record<string, unknown>
    const code = data.exitCode ?? data.exit_code
    if (typeof code === "number" && code !== 0) return true
  }
  const text = typeof response === "string" ? response : JSON.stringify(response ?? "")
  return REJECTED_PUSH_RE.test(text)
}

export async function evaluatePosttoolusePushCooldown(input: unknown): Promise<SwizHookOutput> {
  const hookInput = input as PostToolHookInput

  const command = getEligibleCommand(hookInput)
  if (!command) return {}

  if (isBackgroundPush(hookInput, command)) return {}
  if (pushWasRejected(hookInput)) return {}

  const cwd = (hookInput.tool_input?.cwd as string) ?? hookInput.cwd ?? process.cwd()
  for (const push of await gitPushInvocations(command, cwd)) {
    if (!usesPushCooldown(push.args)) continue
    const { repoKey } = await resolveProjectIdentity(push.cwd)
    await recordSuccessfulPush(swizPushCooldownSentinelPath(repoKey), hookInput.session_id)
  }

  return {}
}

const posttoolusePushCooldown: SwizHook<PostToolHookInput> = {
  name: "posttooluse-push-cooldown",
  event: "postToolUse",
  matcher: "Bash",
  timeout: 5,
  // Arms the cooldown pretooluse-push-cooldown enforces; pushes happen inside /push.
  sideEffect: true,
  run(input) {
    return evaluatePosttoolusePushCooldown(input)
  },
}

export default posttoolusePushCooldown

if (import.meta.main) {
  await runSwizHookAsMain(posttoolusePushCooldown as SwizHook<Record<string, any>>)
}
