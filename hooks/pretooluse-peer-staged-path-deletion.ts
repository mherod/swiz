#!/usr/bin/env bun

/**
 * PreToolUse hook: refuse a deletion that would destroy deliberately staged work.
 *
 * `trash <path>` and `git rm --cached <path>` name exactly one file and are as precisely scoped
 * as a command can be — which is why the wildcard rules (`git add -A`, `git clean`, `rm -rf`)
 * miss them entirely, and why `trash` is recommended elsewhere in this manifest as the *safe*
 * alternative to `rm`. In a shared checkout that recommendation has a hole: the file may be a
 * peer's, staged minutes ago, and single-path scoping does nothing to protect it.
 *
 * The check is one question — does the index say someone put this here on purpose — and it
 * fails open on anything it cannot answer.
 */

import {
  deletionRequests,
  findUntrackedPaths,
  formatPeerCreatedDenial,
  removalOperands,
  stagedRemovalProblem,
} from "../src/peer-staged-paths.ts"
import {
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHook,
  type SwizHookOutput,
} from "../src/SwizHook.ts"
import type { ShellHookInput } from "../src/schemas.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import { gitInvocationDirectory } from "../src/utils/git-invocation.ts"
import { resolveSessionFileOwnership } from "../src/utils/session-file-ownership.ts"

/**
 * Untracked targets that another live session is recorded as having created or edited.
 *
 * Positive evidence only: a path missing from every edit log stays allowed. Tool integrations
 * bypass that log, so absence is not proof of a peer, and treating it as proof would block a
 * session from cleaning up its own scratch files.
 */
async function findPeerCreatedPaths(
  targets: readonly string[],
  cwd: string,
  sessionId: string | undefined
): Promise<string[]> {
  const untracked = await findUntrackedPaths(targets, cwd)
  if (untracked.length === 0) return []
  const ownership = await resolveSessionFileOwnership(cwd, sessionId, untracked)
  return ownership.editedByOthers
}

export async function evaluatePeerStagedPathDeletion(
  input: ShellHookInput
): Promise<SwizHookOutput> {
  if (!isShellTool(input.tool_name ?? "")) return {}

  const command = input.tool_input?.command ?? ""

  for (const { args, globalArgs } of deletionRequests(command)) {
    const cwd = await gitInvocationDirectory(globalArgs, input.cwd ?? process.cwd())
    if (!cwd) continue
    const problem = await stagedRemovalProblem(args, cwd)
    if (problem) return preToolUseDeny(problem)
    const peerCreated = await findPeerCreatedPaths(removalOperands(args), cwd, input.session_id)
    if (peerCreated.length > 0) return preToolUseDeny(formatPeerCreatedDenial(peerCreated))
  }
  return {}
}

const pretooluesePeerStagedPathDeletion: SwizHook<ShellHookInput> = {
  name: "pretooluse-peer-staged-path-deletion",
  event: "preToolUse",
  matcher: "Bash",
  timeout: 5,
  run(input) {
    return evaluatePeerStagedPathDeletion(input)
  },
}

export default pretooluesePeerStagedPathDeletion

if (import.meta.main) {
  await runSwizHookAsMain(pretooluesePeerStagedPathDeletion)
}
