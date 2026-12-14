#!/usr/bin/env bun

// Stop hook: Block stop when the remote has too many branches.
// Fires when `origin` has more than BRANCH_LIMIT remote-tracking branches.
// Cooldown (cooldownSeconds: 7200 in manifest) is enforced by the dispatcher.
//
// Dual-mode: exports a SwizStopHook for inline dispatch and remains
// executable as a standalone script for backwards compatibility and testing.

import { git } from "../src/git-helpers.ts"
import { isGitRepoForHookPayload } from "../src/repository-capability.ts"
import { runSwizHookAsMain, type SwizHookOutput, type SwizStopHook } from "../src/SwizHook.ts"
import { type StopHookInput, stopHookInputSchema } from "../src/schemas.ts"
import { skillAdvice } from "../src/skill-utils.ts"
import { blockStopObj } from "../src/utils/hook-response.ts"

const BRANCH_LIMIT = 40

async function evaluate(input: StopHookInput): Promise<SwizHookOutput> {
  const cwd = input.cwd ?? process.cwd()

  if (!(await isGitRepoForHookPayload(input, cwd))) return {}

  const raw = await git(["branch", "-r"], cwd)
  if (!raw) return {}

  const branches = raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("origin/") && !l.includes("->"))

  const count = branches.length
  if (count <= BRANCH_LIMIT) return {}

  const excess = count - BRANCH_LIMIT
  const reason =
    `Remote 'origin' has ${count} branches (limit: ${BRANCH_LIMIT}, ${excess} over limit).\n\n` +
    `Too many stale branches accumulate over time and slow down git operations, ` +
    `code review, and branch listing. Prune merged and unused branches before stopping.\n\n` +
    skillAdvice(
      "prune-branches",
      "Use the /prune-branches skill to clean up merged and unused branches.",
      "Refresh tracking refs with `git fetch origin --prune`, then inspect `git branch -r` and `gh pr list --state open`. " +
        "Check each candidate against the actual integration base. Keep protected, active and peer-owned branches. " +
        "Only prune confirmed merged branches you are authorized to remove. If none qualify, report the remaining count and why."
    )

  return blockStopObj(reason)
}

const stopUpstreamBranchCount: SwizStopHook = {
  name: "stop-upstream-branch-count",
  event: "stop",
  timeout: 10,
  cooldownSeconds: 7200,

  run(rawInput) {
    const input = stopHookInputSchema.parse(rawInput)
    return evaluate(input)
  },
}

export default stopUpstreamBranchCount

if (import.meta.main) {
  await runSwizHookAsMain(stopUpstreamBranchCount)
}
