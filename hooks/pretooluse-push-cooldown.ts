#!/usr/bin/env bun

/**
 * PreToolUse hook: Enforce a configurable cooldown between git pushes.
 * Cooldown is configurable via `swiz settings set push-cooldown-minutes <N>` (default: 1 minute).
 *
 * Reads the last-push timestamp written by posttooluse-push-cooldown.ts.
 * If a push was made within the cooldown window, the hook blocks the new attempt.
 * The sentinel is only written *after* a push executes (PostToolUse), so
 * blocked pushes — rejected by a later PreToolUse hook — do not arm the cooldown.
 *
 * Bypass: force flags (--force, -f, --force-with-lease, --force-if-includes)
 * skip the cooldown. Recommended alternative: `swiz push-wait` which waits
 * for cooldown expiry then pushes automatically.
 *
 * Dual-mode: exports a SwizShellHook for inline dispatch and remains
 * executable as a standalone script for backwards compatibility and testing.
 */

import { resolveProjectIdentity } from "../src/project-identity.ts"
import { checkCooldown, pushCooldownMs } from "../src/push-cooldown-state.ts"
import {
  preToolUseAllow,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizShellHook,
} from "../src/SwizHook.ts"
import type { ShellHookInput } from "../src/schemas.ts"
import { readSwizSettings } from "../src/settings.ts"
import { swizPushCooldownSentinelPath } from "../src/temp-paths.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import { gitPushInvocations, usesPushCooldown } from "../src/utils/git-push-target.ts"

async function eligiblePushes(input: ShellHookInput) {
  const command = (input.tool_input?.command as string) ?? ""
  if (!command.includes("push")) return []
  const cwd = (input.tool_input?.cwd as string) ?? input.cwd ?? process.cwd()
  return (await gitPushInvocations(command, cwd)).filter(({ args }) => usesPushCooldown(args))
}

export async function evaluatePretoolusePushCooldown(
  input: ShellHookInput
): Promise<SwizHookOutput> {
  if (!isShellTool(input.tool_name ?? "")) return {}

  const pushes = await eligiblePushes(input)
  if (!pushes.length) return {}
  const cooldownMs = pushCooldownMs((await readSwizSettings()).pushCooldownMinutes)
  for (const push of pushes) {
    const { repoKey } = await resolveProjectIdentity(push.cwd)
    const result = await checkCooldown(
      swizPushCooldownSentinelPath(repoKey),
      cooldownMs,
      input.session_id
    )
    if (result.blocked) return preToolUseDeny(result.message!)
  }

  return preToolUseAllow(
    "Continue in push-cooldown mode: cooldown window is clear for this repository."
  )
}

const pretoolusePushCooldown: SwizShellHook = {
  name: "pretooluse-push-cooldown",
  event: "preToolUse",
  matcher: "Bash",
  timeout: 5,

  run(input) {
    return evaluatePretoolusePushCooldown(input as ShellHookInput)
  },
}

export default pretoolusePushCooldown

// ─── Standalone execution (file-based dispatch / manual testing) ────────────
if (import.meta.main) await runSwizHookAsMain(pretoolusePushCooldown)
