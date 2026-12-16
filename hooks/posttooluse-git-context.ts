#!/usr/bin/env bun

// PostToolUse hook: Inject git status and swiz git settings/branch protection rules.
// 1. Codex groups tool feedback together, so only report problems that need attention there.
//    Other agents receive a one-line git status summary (respecting a 60s cooldown).
// 2. After git commands when the worktree is dirty, also injects prescriptive directives
//    based on swiz settings and branch protection.
//
// Dual-mode: exports a SwizHook for inline dispatch and remains
// executable as a standalone script for backwards compatibility and testing.

import { z } from "zod"
import { detectCurrentAgentFromHookPayload } from "../src/agent-paths.ts"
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
  branchRecoveryAdvice,
  buildBranchStateSystemMessage,
  buildGitContextLine,
  CHECK_UPSTREAM,
  type GitContextLineOptions,
  isDetachedBranch,
} from "../src/utils/git-context-messages.ts"
import {
  appendBranchProtectionFromStore,
  type BranchProtectionSummary,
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
  gitStatus: GitStatusV2,
  excludedOnly: boolean,
  gitCommand: boolean
): boolean {
  return gitCommand && !excludedOnly && gitStatus.total > 0 && !isDetachedBranch(gitStatus.branch)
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

function branchWarning(
  status: GitStatusV2,
  policy: GitContextLineOptions,
  localWork: boolean
): string {
  const recovery = branchRecoveryAdvice(status.branch, policy, localWork)
  if (recovery) return recovery
  if (status.upstreamGone) return CHECK_UPSTREAM
  if (status.ahead && status.behind)
    return "The branch has diverged. Reconcile the histories before pushing."
  if (policy.sessionChangeCount === 0)
    return `On branch ${status.branch}. Leave changes excluded from this session untouched.`
  return ""
}

function codexGitMessage(
  status: GitStatusV2,
  policy: GitContextLineOptions,
  peerFiles: number,
  gitCommand: boolean
): string {
  if (peerFiles > 0) {
    return "Another session owns changes in this checkout. Check file ownership before staging and leave peer files untouched."
  }
  if (isDetachedBranch(status.branch)) return buildGitContextLine(status, policy)
  const localWork = (policy.sessionChangeCount ?? status.total) > 0 || status.ahead > 0
  const warning = branchWarning(status, policy, localWork)
  if (warning) return warning
  if (!gitCommand || (!localWork && !status.behind)) return ""
  return codexBranchSummary(status, policy)
}

function codexBranchSummary(status: GitStatusV2, policy: GitContextLineOptions): string {
  const files = policy.sessionChangeCount ?? status.total
  const facts = [`On branch ${status.branch}.`]
  const upstream = status.upstream ?? "upstream"
  if (files) facts.push(`${files} uncommitted file${files === 1 ? "" : "s"}.`)
  if (status.ahead) facts.push(`${status.ahead} ahead of ${upstream}.`)
  if (status.behind) facts.push(`${status.behind} behind ${upstream}.`)
  if (policy.trunkMode) facts.push("Trunk mode is active.")
  else if (policy.strictNoDirectMain || policy.collaborationMode === "team")
    facts.push("A PR is required.")
  return facts.join(" ")
}

/** Show the actionable counts without expanding every configured status-check name. */
export function codexProtectionSummary(
  protection: BranchProtectionSummary | null | undefined
): string {
  if (!protection) return ""
  const reviews = protection.requiredReviews?.requiredApprovingReviewCount
  const checks = protection.requiredStatusChecks?.contexts.length
  const rules = []
  if (reviews) rules.push(`${reviews} approval${reviews === 1 ? "" : "s"}`)
  if (checks) rules.push(`${checks} status check${checks === 1 ? "" : "s"}`)
  if (protection.requiredLinearHistory) rules.push("linear history")
  return rules.length ? `Branch protection requires ${rules.join(", ")}.` : ""
}

async function withCachedProtection(cwd: string, branch: string, summary: string): Promise<string> {
  const { getRepoSlug } = await import("../src/git-helpers.ts")
  const slug = await getRepoSlug(cwd)
  if (!slug) return summary
  const { getIssueStore } = await import("../src/issue-store.ts")
  const protection = getIssueStore().getBranchProtection<BranchProtectionSummary>(slug, branch)
  return [summary, codexProtectionSummary(protection)].filter(Boolean).join(" ")
}

async function postToolGitMessages(
  cwd: string,
  effective: EffectiveSwizSettings,
  gitStatus: GitStatusV2,
  input: ToolHookInput,
  gitCommand: boolean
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
  if (detectCurrentAgentFromHookPayload(input)?.id === "codex") {
    if (detailed) return { summary: "" }
    const peers = ownership ? ownership.editedByOthers.length : 0
    return { summary: codexGitMessage(gitStatus, policy, peers, gitCommand) }
  }
  return await detailedGitMessages(cwd, gitStatus, policy, ownership, detailed)
}

async function detailedGitMessages(
  cwd: string,
  gitStatus: GitStatusV2,
  policy: EffectiveSwizSettings & { defaultBranch?: string; sessionChangeCount?: number },
  ownership: Awaited<ReturnType<typeof resolveGitContextOwnership>>,
  detailed: boolean
) {
  let statusLine = detailed ? "" : await buildPostToolGitStatusLine(cwd, policy, gitStatus)
  if (ownership) statusLine = appendSessionFileOwnershipContext(statusLine, ownership).trim()
  return {
    summary: undefined,
    statusLine,
    excludedOnly: policy.sessionChangeCount === 0,
    systemMsg: detailed ? "" : buildBranchStateSystemMessage(gitStatus, policy),
  }
}

async function renderGitMessages(
  messages: Awaited<ReturnType<typeof postToolGitMessages>>,
  cwd: string,
  effective: EffectiveSwizSettings,
  gitStatus: GitStatusV2,
  gitCommand: boolean
): Promise<SwizHookOutput> {
  if (messages.summary !== undefined) {
    if (!messages.summary) return {}
    const text = gitCommand
      ? await withCachedProtection(cwd, gitStatus.branch, messages.summary)
      : messages.summary
    return buildContextHookOutput("PostToolUse", text, { rephrase: false })
  }
  const { statusLine, systemMsg, excludedOnly } = messages
  if (!statusLine) return {}
  const { getRepoSlug } = await import("../src/git-helpers.ts")
  const directives = shouldLoadDirectives(gitStatus, excludedOnly, gitCommand)
    ? await loadGitDirectives(cwd, effective, gitStatus, getRepoSlug)
    : []
  const additionalContext = [statusLine, ...directives].join("\n")
  const hasExplicitBranchPolicy = Boolean(effective.trunkMode || effective.strictNoDirectMain)
  return buildSplitContextHookOutput("PostToolUse", additionalContext, systemMsg, {
    rephrase:
      !hasExplicitBranchPolicy &&
      !isDetachedBranch(gitStatus.branch) &&
      !containsConcurrentWorkGuidance(additionalContext),
  })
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
      { getGitStatusV2, GIT_ANY_CMD_RE },
      { getEffectiveSwizSettingsForToolHook },
      { fetchGitStatusFromDaemon },
    ] = await Promise.all([
      import("../src/tool-matchers.ts"),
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
    const command = input.tool_input?.command
    const gitCommand =
      isShellTool(input.tool_name ?? "") &&
      typeof command === "string" &&
      GIT_ANY_CMD_RE.test(command)
    const messages = await postToolGitMessages(cwd, effective, gitStatus, input, gitCommand)
    return await renderGitMessages(messages, cwd, effective, gitStatus, gitCommand)
  },
}

export default posttoolusGitContext

if (import.meta.main) {
  await runSwizHookAsMain(posttoolusGitContext)
}
