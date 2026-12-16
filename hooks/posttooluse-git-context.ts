#!/usr/bin/env bun

// PostToolUse hook: Inject git status and swiz git settings/branch protection rules.
// 1. Always injects a one-line git status summary (respecting a 60s cooldown).
// 2. After git commands when the worktree is dirty, also injects prescriptive directives
//    based on swiz settings and branch protection.
//
// Dual-mode: exports a SwizHook for inline dispatch and remains
// executable as a standalone script for backwards compatibility and testing.

import { z } from "zod"
import { promptObject } from "../src/ai-providers.ts"
import { isGitRepoForHookPayload } from "../src/repository-capability.ts"
import {
  buildContextHookOutput,
  buildSplitContextHookOutput,
  runSwizHookAsMain,
  type SwizHook,
  type SwizHookOutput,
} from "../src/SwizHook.ts"
import type { ToolHookInput } from "../src/schemas.ts"
import type { EffectiveSwizSettings } from "../src/settings.ts"
import { containsConcurrentWorkGuidance } from "../src/utils/concurrent-work-guidance.ts"
import { detachedHeadToolContext } from "../src/utils/detached-head-context.ts"
import { readWorktreeHead } from "../src/utils/git-checkout.ts"
import {
  buildBranchStateSystemMessage,
  buildGitContextLine,
  isDetachedBranch,
} from "../src/utils/git-context-messages.ts"
import {
  appendBranchProtectionFromStore,
  buildGitRelevantSettingLines,
} from "../src/utils/git-post-tool-directives.ts"
import {
  type GitStatusV2,
  getDefaultBranch,
  getUnpushedCommitSummaries,
} from "../src/utils/git-utils.ts"
import { cleanPeerBranch, peerBranchGuidance } from "../src/utils/session-branch-ownership.ts"
import {
  appendSessionFileOwnershipContext,
  resolveGitContextOwnership,
  sessionChangeCount,
} from "../src/utils/session-file-ownership.ts"

/** @deprecated Import from `src/utils/git-utils.ts` or `hook-utils` re-exports. */

async function refineDirectives(lines: string[]): Promise<{
  directives: string[]
}> {
  try {
    return await promptObject(
      `Refine the following into more digestible directives: ${lines.join("\n")}`,
      z.object({
        directives: z.array(z.string()).min(8).max(10),
      }),
      { timeout: 2_000 }
    )
  } catch {
    return {
      directives: lines || [],
    }
  }
}

async function getGitStatus(
  cwd: string,
  fetchGitStatusFromDaemon: (cwd: string) => Promise<GitStatusV2 | null>,
  getGitStatusV2: (cwd: string) => Promise<GitStatusV2 | null>
) {
  const cached = await fetchGitStatusFromDaemon(cwd)
  // The daemon sends counts only. Resolve dirty paths before advising a session
  // about a commit so its ownership exclusions can be applied.
  if (!cached || (cached.total > 0 && !cached.lines.length)) return await getGitStatusV2(cwd)
  // A checkout can detach or reattach between daemon snapshots.
  if (isDetachedBranch(cached.branch) || (await readWorktreeHead(cwd))?.commit) {
    return await getGitStatusV2(cwd)
  }
  return cached
}

function shouldLoadDirectives(
  input: ToolHookInput,
  gitStatus: GitStatusV2,
  excludedOnly: boolean,
  isShellTool: (name: string) => boolean,
  GIT_ANY_CMD_RE: RegExp
): boolean {
  if (excludedOnly || gitStatus.total === 0 || isDetachedBranch(gitStatus.branch)) return false
  const { tool_name } = input
  if (!tool_name || !isShellTool(tool_name)) return false
  const command = (input.tool_input as Record<string, any>)?.command as string | undefined
  if (!command) return false
  return GIT_ANY_CMD_RE.test(command)
}

async function loadGitDirectives(
  cwd: string,
  effective: any,
  gitStatus: GitStatusV2,
  getRepoSlug: (cwd: string) => Promise<string | null>
): Promise<string[]> {
  const lines = buildGitRelevantSettingLines(effective)
  const repoSlug = await getRepoSlug(cwd)
  if (gitStatus.branch && repoSlug) {
    const { getIssueStore } = await import("../src/issue-store.ts")
    appendBranchProtectionFromStore(lines, getIssueStore(), repoSlug, gitStatus.branch)
  }

  if (lines.length > 0) {
    const refined = await refineDirectives(lines)
    return refined.directives
  }
  return []
}

async function buildPostToolGitStatusLine(
  cwd: string,
  effective: EffectiveSwizSettings & { defaultBranch?: string; sessionChangeCount?: number },
  gitStatus: GitStatusV2
): Promise<string> {
  const unpushedCommitSummaries = gitStatus.ahead > 0 ? await getUnpushedCommitSummaries(cwd) : []
  return buildGitContextLine(
    gitStatus,
    {
      sessionChangeCount: effective.sessionChangeCount,
      defaultBranch: effective.defaultBranch,
      collaborationMode: effective.collaborationMode,
      trunkMode: effective.trunkMode,
      strictNoDirectMain: effective.strictNoDirectMain,
    },
    unpushedCommitSummaries
  )
}

function needsDefaultBranch(effective: EffectiveSwizSettings): boolean {
  return (
    effective.trunkMode ||
    effective.strictNoDirectMain ||
    effective.collaborationMode === "team" ||
    effective.collaborationMode === "relaxed-collab"
  )
}

async function postToolGitMessages(
  cwd: string,
  effective: EffectiveSwizSettings,
  gitStatus: GitStatusV2,
  input: ToolHookInput
) {
  // The dedicated hook already explains this checkout. Keep file ownership without repeating advice.
  const detailed =
    isDetachedBranch(gitStatus.branch) && Boolean(await detachedHeadToolContext(input, false))
  const ownership = await resolveGitContextOwnership(cwd, input, gitStatus)
  const policy = {
    ...effective,
    sessionChangeCount: sessionChangeCount(ownership),
    defaultBranch:
      !detailed && needsDefaultBranch(effective) ? await getDefaultBranch(cwd) : undefined,
  }
  let statusLine = detailed ? "" : await buildPostToolGitStatusLine(cwd, policy, gitStatus)
  if (ownership) statusLine = appendSessionFileOwnershipContext(statusLine, ownership).trim()
  return {
    statusLine,
    excludedOnly: policy.sessionChangeCount === 0,
    systemMsg: detailed ? "" : buildBranchStateSystemMessage(gitStatus, policy),
  }
}

const posttoolusGitContext: SwizHook = {
  name: "posttooluse-git-context",
  event: "postToolUse",
  cooldownSeconds: 60,
  cooldownMode: "always",
  timeout: 5,

  async run(input: ToolHookInput): Promise<SwizHookOutput> {
    const { cwd } = input
    if (!cwd) return {}

    const [
      { isShellTool },
      { getRepoSlug },
      { getGitStatusV2, GIT_ANY_CMD_RE },
      { getEffectiveSwizSettingsForToolHook },
      { fetchGitStatusFromDaemon },
    ] = await Promise.all([
      import("../src/tool-matchers.ts"),
      import("../src/git-helpers.ts"),
      import("../src/utils/git-utils.ts"),
      import("../src/utils/hook-effective-settings.ts"),
      import("../src/utils/daemon-git-state.ts"),
    ])

    if (!(await isGitRepoForHookPayload(input, cwd))) {
      return {}
    }

    const effective = await getEffectiveSwizSettingsForToolHook({
      cwd,
      session_id: input.session_id,
      payload: input as Record<string, any>,
    })
    const gitStatus = await getGitStatus(cwd, fetchGitStatusFromDaemon, getGitStatusV2)
    if (!gitStatus) return {}
    const peer = await cleanPeerBranch(input, gitStatus)
    if (peer) {
      return buildContextHookOutput("PostToolUse", peerBranchGuidance(peer), {
        rephrase: false,
      })
    }
    const { statusLine, systemMsg, excludedOnly } = await postToolGitMessages(
      cwd,
      effective,
      gitStatus,
      input
    )
    if (!statusLine) return {}

    let directives: string[] = []
    if (shouldLoadDirectives(input, gitStatus, excludedOnly, isShellTool, GIT_ANY_CMD_RE)) {
      directives = await loadGitDirectives(cwd, effective, gitStatus, getRepoSlug)
    }

    const additionalContext = [statusLine, ...directives].filter(Boolean).join("\n")
    const hasExplicitBranchPolicy = Boolean(effective.trunkMode || effective.strictNoDirectMain)
    return buildSplitContextHookOutput("PostToolUse", additionalContext, systemMsg, {
      rephrase:
        !hasExplicitBranchPolicy &&
        !isDetachedBranch(gitStatus.branch) &&
        !containsConcurrentWorkGuidance(additionalContext),
    })
  },
}

export default posttoolusGitContext

if (import.meta.main) {
  await runSwizHookAsMain(posttoolusGitContext)
}
