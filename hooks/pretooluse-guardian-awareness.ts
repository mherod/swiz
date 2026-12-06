#!/usr/bin/env bun

/** Explain Codex Git sandbox failures and avoid unnecessary guardian reviews. */

import { detectCurrentAgentFromHookPayload } from "../src/agent-paths.ts"
import { blockedBranchDeletion, branchDeletionRefs } from "../src/branch-deletion-retry.ts"
import {
  GIT_ADD_GUARDIAN_DENIAL_LIMIT,
  GIT_ADD_GUARDIAN_DENIAL_MARKER,
  GIT_ADD_GUARDIAN_DENIAL_TOKEN,
  type GuardianReviewContext,
  getGuardianReviewContext,
  type SandboxAttemptEvidence,
} from "../src/guardian-review.ts"
import {
  buildContextHookOutput,
  preToolUseAllow,
  preToolUseAllowWithContext,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizShellHook,
} from "../src/SwizHook.ts"
import { type ShellHookInput, shellHookInputSchema } from "../src/schemas.ts"
import type { EffectiveSwizSettings } from "../src/settings/types.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import {
  buildOwnershipHoldReason,
  type PeerHeldFilesResult,
  resolvePeerHeldFiles,
} from "../src/utils/session-file-ownership.ts"
import {
  gitSubcommandRe,
  type ParsedGitInvocationTokens,
  parseGitInvocationTokens,
  splitShellSegments,
  stripQuotedShellStrings,
} from "../src/utils/shell-patterns.ts"

const GIT_ADD_RE = gitSubcommandRe("add\\b")
const GIT_METADATA_WRITES = new Set([
  "add",
  "commit",
  "fetch",
  "pull",
  "push",
  "checkout",
  "switch",
  "merge",
  "rebase",
  "cherry-pick",
])

const GIT_SANDBOX_GUIDANCE = [
  "Codex Git sandbox guidance: .git/FETCH_HEAD, .git/index.lock, and refs can be read-only even when the working tree is writable.",
  "Run Git metadata writes and read-only checks in separate tool calls. For example, run `git fetch origin` first, then `git rev-parse HEAD origin/main` separately. A command without a matching allow rule can keep the entire combined shell invocation inside the sandbox.",
  "Invoke Git directly and use the tool's workdir for the same checkout instead of adding `git -C`. Preserve required Git options, authentication, and operation scope; `git -c ...` and helpers that spawn Git may need their own scoped approval.",
  "After a permission failure on a repeatable operation such as fetching or staging, retry only the smallest already-authorized operation in the ordinary sandbox first. If it still fails, request approval for that exact operation and cite the exact permission error.",
  "This guidance does not override a denied approval or authorize additional Git operations. Keep hooks and sandbox protections enabled; do not chmod Git metadata, delete lock files, or repush a successful remote update to repair local metadata.",
].join("\n\n")

const BRANCH_DELETION_GUIDANCE = [
  "If Git reports permission denied (EACCES), operation not permitted (EPERM), or a read-only filesystem (EROFS) for a ref or packed-refs, stop deleting from that ref store for this run. Keep Git's error and exit status.",
  "A batch may have partially succeeded. In the same checkout, run `git for-each-ref --format='%(refname) %(objectname)' refs/heads refs/remotes` and compare every attempted ref with its reviewed OID. Record absent, unchanged, moved, or unverified refs.",
  "Until access changes, do not retry the deletion, split the batch, or force it. Recheck surviving tips and worktree ownership before any later deletion. A lock error alone does not establish a permission denial.",
].join("\n\n")

function writesWorktreeMetadata([action, ...options]: string[]): boolean {
  if (action !== "prune") return action !== "list"
  let dryRun = false
  for (let index = 0; index < options.length; index++) {
    const option = options[index]!
    if (option === "--") break
    if (option === "--expire") index++
    else if (option === "--no-dry-run") dryRun = false
    else if (option === "--dry-run" || /^-[vn]*n[vn]*$/.test(option)) dryRun = true
  }
  return !dryRun
}

function writesGitMetadata({ subcommand, args }: ParsedGitInvocationTokens): boolean {
  return subcommand === "worktree"
    ? writesWorktreeMetadata(args)
    : GIT_METADATA_WRITES.has(subcommand)
}

function gitSandboxGuidance(command: string, confirmedFailure = false): string | undefined {
  const segments = splitShellSegments(command)
  let guidance: string | undefined
  for (const segment of segments) {
    const git = parseGitInvocationTokens(segment)
    if (!git) continue
    if (git.subcommand === "branch" && branchDeletionRefs(git.args)) return BRANCH_DELETION_GUIDANCE
    if (
      writesGitMetadata(git) &&
      (confirmedFailure || segments.length > 1 || git.globalArgs.length > 0)
    )
      guidance = GIT_SANDBOX_GUIDANCE
  }
  return guidance
}

/** Mixed commands and shell substitutions still need the general escalation checks. */
function isGitOnlyCommand(command: string): boolean {
  if (/\$\(|`|[<>]/.test(command)) return false
  const segments = splitShellSegments(command)
  return segments.length > 0 && segments.every((segment) => parseGitInvocationTokens(segment))
}

function gitSandboxAdvice(input: object, command: string): SwizHookOutput {
  const guidance =
    detectCurrentAgentFromHookPayload(input)?.id === "codex" && gitSandboxGuidance(command)
  return guidance
    ? buildContextHookOutput("PreToolUse", guidance, { rephrase: false })
    : preToolUseAllow("")
}

function avoidanceMessage(
  evidence: Exclude<
    SandboxAttemptEvidence,
    "permission-failed" | "service-manager-failed" | "unknown"
  >
): string {
  if (evidence === "succeeded") {
    return "Guardian review avoided: this command already completed successfully inside the sandbox. Use the existing result and a read-only check if needed. An incidental warning does not warrant replaying it."
  }
  const preamble =
    evidence === "failed"
      ? "Guardian review avoided: the previous attempt failed, but it did not establish a sandbox restriction."
      : "Guardian review avoided: this command has not been attempted inside the sandbox yet."

  return [
    preamble,
    "",
    'Retry without `sandbox_permissions: "require_escalated"`.',
    "If that attempt fails with a concrete permission, filesystem, or network restriction, retry only the smallest command that needs escalation and cite that failure in the justification.",
  ].join("\n")
}

/**
 * The commit -a route is only offered when no other live session holds dirty
 * files here: `git status` renders a peer's tracked modifications identically
 * to the session's own, so the "no unrelated tracked changes" condition is
 * unfalsifiable from status output alone and `commit -a` would stage the
 * peer's work (issue #843, finding A).
 */
export function gitAddAvoidanceMessage(
  recentDenialCount: number,
  ownership: PeerHeldFilesResult
): string {
  const denialNumber = Math.min(recentDenialCount + 1, GIT_ADD_GUARDIAN_DENIAL_LIMIT)
  const peerHeldFiles = ownership.known ? ownership.files : []
  const commitRoute = !ownership.known
    ? [buildOwnershipHoldReason(ownership)]
    : peerHeldFiles.length > 0
      ? [
          "Do not use `git commit -a` here: another live session holds uncommitted edits " +
            `(${peerHeldFiles.slice(0, 10).join(", ")}${peerHeldFiles.length > 10 ? ", …" : ""}), ` +
            "and `-a` would stage their tracked modifications as yours.",
          "Retry only the same narrowly scoped `git add` for your own files.",
        ]
      : [
          "Prefer the non-escalating commit route after checking `git status --short` and `git diff --check`:",
          '  - If every intended file is already tracked, no unrelated tracked changes would be included, and no intended file is untracked, run the normal commit workflow and then `git commit -a -m "<message>"`.',
          "  - `git commit -a` stages tracked modifications and deletions inside the already-approved commit path; the pre-commit hook validates the final index.",
          "  - If any intended file is untracked or unrelated tracked changes exist, do not use `git commit -a`; retry only the same narrowly scoped `git add`.",
        ]
  return [
    `${GIT_ADD_GUARDIAN_DENIAL_MARKER} only needs escalation because the sandbox cannot write Git's index lock.`,
    `Diagnostic: ${GIT_ADD_GUARDIAN_DENIAL_TOKEN}`,
    "",
    `Guardian denial ${denialNumber} of at most ${GIT_ADD_GUARDIAN_DENIAL_LIMIT} for this command.`,
    "Retry permitted by guard: you may retry this same narrowly scoped `git add` after this denial.",
    "After three guardian denials for this command, this guard stands down so the next retry can reach the approval path. This count does not expire while the command remains blocked.",
    ...commitRoute,
    GIT_SANDBOX_GUIDANCE,
  ].join("\n")
}

function gitAddRetryContext(): string {
  return [
    "Guardian retry allowance reached: this narrowly scoped `git add` already received three guardian denials without a successful attempt.",
    "The retry is permitted now. Keep the escalation limited to this `git add` and preserve the original sandbox index-lock failure in the justification.",
    GIT_SANDBOX_GUIDANCE,
  ].join("\n")
}

async function confirmedRestrictionOutput(
  parsed: ShellHookInput,
  context: GuardianReviewContext,
  enforceGitSandbox: boolean
): Promise<SwizHookOutput> {
  const rawCommand = parsed.tool_input?.command ?? ""
  const command = stripQuotedShellStrings(rawCommand)
  if (enforceGitSandbox && GIT_ADD_RE.test(command)) {
    if (context.recentGitAddGuardianDenialCount >= GIT_ADD_GUARDIAN_DENIAL_LIMIT) {
      return preToolUseAllowWithContext(
        "Guardian retry allowance reached for this `git add`.",
        gitAddRetryContext(),
        { rephrase: false }
      )
    }
    const peerHeldFiles = await resolvePeerHeldFiles(parsed.cwd, parsed.session_id)
    return preToolUseDeny(
      gitAddAvoidanceMessage(context.recentGitAddGuardianDenialCount, peerHeldFiles)
    )
  }

  const guidance = enforceGitSandbox ? gitSandboxGuidance(rawCommand, true) : undefined
  if (guidance === BRANCH_DELETION_GUIDANCE) {
    return buildContextHookOutput("PreToolUse", guidance, { rephrase: false })
  }
  return preToolUseAllowWithContext(
    "Guardian review follows a confirmed sandbox restriction.",
    [
      "A sandboxed attempt failed because of a concrete permission or network restriction. Keep this escalation narrowly scoped to the blocked operation and preserve the failure in the justification.",
      ...(guidance ? [guidance] : []),
    ].join("\n\n"),
    { rephrase: false }
  )
}

function gitSandboxEnforcementEnabled(input: ShellHookInput): boolean {
  const settings = input._effectiveSettings as Partial<EffectiveSwizSettings> | undefined
  return settings?.gitSandboxEnforcement !== false
}

async function branchRetryDenial(
  parsed: ShellHookInput,
  enabled: boolean
): Promise<SwizHookOutput | undefined> {
  if (!enabled) return undefined
  const ref = await blockedBranchDeletion(
    parsed.tool_input?.command ?? "",
    parsed.cwd,
    parsed.transcript_path,
    parsed.session_id
  )
  if (!ref) return undefined
  return preToolUseDeny(
    [
      `Git already reported a ref permission error while deleting \`${ref}\` in this session. This repeat is blocked.`,
      "Inspect the surviving refs with `git for-each-ref --format='%(refname) %(objectname)' refs/heads refs/remotes`.",
      "Start a fresh run after access is restored and the tips have been reviewed.",
    ].join("\n\n")
  )
}

export async function evaluateGuardianAwareness(input: unknown): Promise<SwizHookOutput> {
  const parsed = shellHookInputSchema.parse(input)
  if (!isShellTool(parsed.tool_name ?? "")) return preToolUseAllow("")

  const rawCommand = parsed.tool_input?.command ?? ""
  const enforceGitSandbox = gitSandboxEnforcementEnabled(parsed)
  if (!enforceGitSandbox && isGitOnlyCommand(rawCommand)) return preToolUseAllow("")

  const denial = await branchRetryDenial(parsed, enforceGitSandbox)
  if (denial) return denial

  const context = getGuardianReviewContext(parsed)
  if (!context)
    return enforceGitSandbox ? gitSandboxAdvice(parsed, rawCommand) : preToolUseAllow("")

  return await escalationReviewOutput(parsed, context, enforceGitSandbox)
}

async function escalationReviewOutput(
  parsed: ShellHookInput,
  context: GuardianReviewContext,
  enforceGitSandbox: boolean
): Promise<SwizHookOutput> {
  if (
    enforceGitSandbox &&
    ["failed", "unknown"].includes(context.priorSandboxAttempt) &&
    gitSandboxGuidance(parsed.tool_input?.command ?? "") === BRANCH_DELETION_GUIDANCE
  ) {
    if (context.priorSandboxAttempt === "failed") {
      return preToolUseDeny(
        "The previous branch deletion failed without establishing a ref permission denial. Inspect Git's error and the surviving refs. If Git reports an unmerged branch, verify its integration and PR history before proposing another deletion."
      )
    }
    return buildContextHookOutput(
      "PreToolUse",
      `The prior deletion outcome is unknown. Collect any running attempt, then reconcile every requested ref before issuing another deletion.\n\n${BRANCH_DELETION_GUIDANCE}`,
      { rephrase: false }
    )
  }
  if (context.priorSandboxAttempt === "unknown") {
    return buildContextHookOutput(
      "PreToolUse",
      "The available transcript does not establish the complete prior attempt history or final result. " +
        "Compaction and bounded history scans can omit older receipts. " +
        "Yielded commands can deliver their result through a separate continuation call. " +
        "Wait for any still-running attempt before retrying, preserve the actual failure in the justification, " +
        "and keep the retry limited to the blocked operation. Normal approval review must decide access; " +
        "incomplete transcript evidence neither grants permission nor overrides a denied approval.",
      { rephrase: false }
    )
  }

  if (context.priorSandboxAttempt === "permission-failed") {
    return await confirmedRestrictionOutput(parsed, context, enforceGitSandbox)
  }

  if (context.priorSandboxAttempt === "service-manager-failed") {
    return preToolUseAllowWithContext(
      "Approval review follows a failed user LaunchAgent bootstrap.",
      "The same operation reported a launchctl bootstrap failure inside the sandbox with error 5 (Input/output error). " +
        "That generic service-manager error does not establish whether the plist or sandbox access caused the failure. " +
        "Verify the plist and existing service state, then let normal approval review decide the narrowly scoped retry. " +
        "Preserve the error in the justification; this guidance grants no privilege and does not override a denied approval.",
      { rephrase: false }
    )
  }

  return preToolUseDeny(avoidanceMessage(context.priorSandboxAttempt))
}

const pretooluseGuardianAwareness: SwizShellHook = {
  name: "pretooluse-guardian-awareness",
  event: "preToolUse",
  matcher: "Bash",
  timeout: 5,
  run(input) {
    return evaluateGuardianAwareness(input)
  },
}

export default pretooluseGuardianAwareness

if (import.meta.main) await runSwizHookAsMain(pretooluseGuardianAwareness)
