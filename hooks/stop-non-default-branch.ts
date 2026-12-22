#!/usr/bin/env bun

// Stop hook: Block stop if current branch is not the default branch.
// Runs late in the manifest so higher-priority blockers (secrets, git state, CI) win first.
//
// A feature branch normally must be integrated or left from the default branch.
// A branch without an open PR normally requires returning to the default branch.
// A linked checkout can already have its work delivered by the primary trunk checkout.
// A conflicting linked worktree is the preservation exception: once its work is
// pushed to an open PR, forcing checkout or integration could make recovery harder.
// An observer leaves a verified peer's dirty files or clean branch in place.
//
// Dual-mode: SwizStopHook for inline dispatch + subprocess via runSwizHookAsMain.

import { realpath } from "node:fs/promises"
import {
  detectForkTopology,
  findGitWorkTree,
  forkPrCreateCmd,
  forkPushCmd,
  getRepoSlug,
  ghJsonViaDaemon,
  git,
  hasGhCli,
} from "../src/git-helpers.ts"
import {
  deferGithubAdvice,
  deferredGithubCheck,
  optionalGithubCheck,
} from "../src/github-advisories.ts"
import { isGitRepoForHookPayload } from "../src/repository-capability.ts"
import type { SwizHookOutput, SwizStopHook } from "../src/SwizHook.ts"
import { runSwizHookAsMain } from "../src/SwizHook.ts"
import { type StopHookInput, stopHookInputSchema } from "../src/schemas.ts"
import { readProjectSettings } from "../src/settings.ts"
import { skillAdvice } from "../src/skill-utils.ts"
import { hasRunningBackgroundAgent } from "../src/stop-delivery.ts"
import { recoveryPolicy } from "../src/utils/detached-head-recovery.ts"
import { getDefaultBranch, getGitStatusV2, isDefaultBranch } from "../src/utils/git-utils.ts"
import { checkCheckout, listWorktrees } from "../src/utils/git-worktree-state.ts"
import { blockStopObj } from "../src/utils/hook-response.ts"
import { cleanPeerBranch, peerBranchGuidance } from "../src/utils/session-branch-ownership.ts"
import {
  buildOwnershipHoldReason,
  hasOnlyPeerOwnedChanges,
  type PeerHeldFilesResult,
  resolvePeerHeldFiles,
  resolveSessionFileOwnershipResult,
} from "../src/utils/session-file-ownership.ts"
import { quotePosixShellArg } from "../src/utils/shell-patterns.ts"
import type { WorktreePreservationDecision } from "../src/worktree-preservation.ts"
import { evaluateWorktreePreservation } from "../src/worktree-preservation.ts"
import { linkedTrunkStep } from "./stop-git-status/detached-recovery.ts"

interface OpenBranchPr {
  reviewDecision?: string
  mergeable: string
  number: number
}

export interface MergedBranchPr {
  number: number
  headRefOid: string
}

type ForkTopology = Awaited<ReturnType<typeof detectForkTopology>>

/** `known: false` when gh is missing or the query failed — absence of a PR is unproven. */
export interface OpenBranchPrState {
  known: boolean
  pr: OpenBranchPr | null
}

const BRANCH_PR_CACHE_TTL_MS = 30_000

async function getOpenBranchPrState(
  branch: string,
  cwd: string
): Promise<OpenBranchPrState | typeof deferredGithubCheck> {
  if (!hasGhCli() || !branch || !(await getRepoSlug(cwd))) return { known: false, pr: null }
  const prs = await ghJsonViaDaemon<OpenBranchPr[]>(
    [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "open",
      "--json",
      "mergeable,number,reviewDecision",
    ],
    cwd,
    { ttlMs: BRANCH_PR_CACHE_TTL_MS }
  )
  if (!Array.isArray(prs)) return deferredGithubCheck
  return { known: true, pr: prs[0] ?? null }
}

/** Most recent merged PR whose head is this branch, or null when none (or gh unavailable). */
async function getMergedBranchPr(branch: string, cwd: string): Promise<MergedBranchPr | null> {
  if (!hasGhCli() || !branch || !(await getRepoSlug(cwd))) return null
  const prs = await ghJsonViaDaemon<MergedBranchPr[]>(
    [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "merged",
      "--limit",
      "1",
      "--json",
      "number,headRefOid",
    ],
    cwd,
    { ttlMs: BRANCH_PR_CACHE_TTL_MS }
  )
  return prs?.[0] ?? null
}

function returnToDefault(defaultBranch: string): string {
  return (
    "Check `git status --short --branch` and `git worktree list`. " +
    `Use the existing ${defaultBranch} checkout if occupied. Otherwise, once clean and the local branch is verified, run \`git checkout ${quotePosixShellArg(defaultBranch)}\`. ` +
    "Check upstream tracking before syncing."
  )
}

function outstandingReview(pr: OpenBranchPr): string {
  return (
    `PR #${pr.number} has outstanding change requests. Stay on the PR branch and use /pr-comments-address. ` +
    "Verify fixes with /commit and /push, then request re-review when authorized. Wait for the requests to clear before switching."
  )
}

export function buildMergedPrReason(
  branch: string,
  defaultBranch: string,
  pr: MergedBranchPr,
  unmergedCommits: number
): string {
  if (unmergedCommits > 0) {
    return (
      `'${branch}' has ${unmergedCommits} commit(s) made after the merged PR head (#${pr.number}).\n` +
      `Preserve these commits on the current branch. Inspect git log --oneline ${pr.headRefOid}..HEAD and follow project policy for integration into '${defaultBranch}'.`
    )
  }
  return `PR #${pr.number} for '${branch}' has already been merged.\n${returnToDefault(defaultBranch)}`
}

async function countCommitsAfter(headRefOid: string, cwd: string): Promise<number> {
  const out = await git(["rev-list", "--count", `${headRefOid}..HEAD`], cwd)
  const n = Number(out)
  return Number.isFinite(n) ? n : 0
}

async function resolveMergedPrBlock(
  branch: string,
  defaultBranch: string,
  pr: OpenBranchPr | null,
  cwd: string
): Promise<SwizHookOutput | null> {
  if (pr) return null
  const merged = await getMergedBranchPr(branch, cwd)
  if (!merged) return null
  const extra = await countCommitsAfter(merged.headRefOid, cwd)
  return blockStopObj(buildMergedPrReason(branch, defaultBranch, merged, extra))
}

export function buildTrunkModeOutput(
  branch: string,
  defaultBranch: string,
  ownership: PeerHeldFilesResult,
  pr?: OpenBranchPr | null
): ReturnType<typeof blockStopObj> {
  const hold = buildOwnershipHoldReason(ownership)
  if (hold) return blockStopObj(hold)
  if (pr?.reviewDecision === "CHANGES_REQUESTED") return blockStopObj(outstandingReview(pr))
  return blockStopObj(
    `Stopping on branch '${branch}' — trunk mode requires the default branch ('${defaultBranch}') before the session ends.\n\n` +
      "Preserve your changes and check for outstanding PR feedback before switching. For a linked checkout, preview committed work with `swiz worktree mainline .`.\n" +
      returnToDefault(defaultBranch) +
      "\n\n" +
      `Do not open a pull request for trunk-mode work; integrate on '${defaultBranch}'.`
  )
}

function buildPreservationOutput(
  branch: string,
  defaultBranch: string,
  defaultRef: string,
  fork: ForkTopology
): ReturnType<typeof blockStopObj> {
  const prCreateCmd = forkPrCreateCmd(defaultBranch, fork)
  const prOpenFallback = [
    `run: ${prCreateCmd} --fill`,
    `  # --fill uses branch name + commits to populate title/body automatically`,
  ].join("\n")
  return blockStopObj(
    `Preserve linked worktree branch '${branch}' before ending this session. It conflicts with '${defaultRef}', so forcing integration or switching away could strand recoverable work.\n\n` +
      `1. Use /commit for your changes in this worktree. Inspect git remote -v and confirm the integration base.\n` +
      `2. For local work without a remote, keep this branch intact and resolve the conflicts with the owner in the intended checkout.\n` +
      `3. For hosted work, verify any existing PR and use /push for '${branch}' on its confirmed remote.\n` +
      `4. Open a PR only if needed: ${skillAdvice("pr-open", "use the /pr-open skill to create a pull request.", prOpenFallback)}\n\n` +
      `Once the pushed PR exists, the branch may remain checked out for recovery and review.`
  )
}

export function buildStandardFeatureBranchReason(
  branch: string,
  defaultBranch: string,
  pr: OpenBranchPr | null,
  fork: ForkTopology,
  ownership: PeerHeldFilesResult
): string {
  const hold = buildOwnershipHoldReason(ownership)
  if (hold) return hold
  let reason = `Stopping on feature branch '${branch}' — the repository must be on '${defaultBranch}' before the session ends.\n\n`

  if (pr?.reviewDecision === "CHANGES_REQUESTED") return outstandingReview(pr)
  if (pr) {
    reason += `PR #${pr.number} is open for this branch. Complete the full PR workflow:\n\n`
    reason += `1. Address any review feedback: \`gh pr view ${pr.number} --comments\`\n`
    reason += `2. Fix all lint and typecheck errors on this branch (including pre-existing ones from ${defaultBranch})\n`
    reason += `3. Use /commit and /push for verified fixes on this branch (\`${forkPushCmd(quotePosixShellArg(branch), fork)}\`).\n`
    reason +=
      "4. Use /pr-qa-and-merge only when checks, review and authorization permit the merge.\n"
    reason +=
      "If approval is pending, leave the PR open. Resolve outstanding change requests before switching.\n"
    reason += returnToDefault(defaultBranch)
    return reason
  }

  reason += `No pull request is open for '${branch}'. Do one of the following before stopping:\n\n`
  const prCreateCmd = forkPrCreateCmd(defaultBranch, fork)
  const prOpenFallback = [
    `run: ${prCreateCmd} --fill`,
    `  # --fill uses branch name + commits to populate title/body automatically`,
  ].join("\n")
  reason += `1. Open a PR: use /commit and /push (\`${forkPushCmd(quotePosixShellArg(branch), fork)}\`), then ${skillAdvice("pr-open", "use the /pr-open skill to create a pull request.", prOpenFallback)}\n`
  reason += `2. If the branch work is already finished (merged or carried onto '${defaultBranch}'), switch back:\n`
  reason += returnToDefault(defaultBranch)
  return reason
}

async function resolveWorktreePreservation(
  cwd: string,
  branch: string,
  defaultBranch: string,
  pr: OpenBranchPr | null
): Promise<WorktreePreservationDecision> {
  const input = { cwd, branch, defaultBranch, trunkMode: false }
  if (pr?.mergeable === "CONFLICTING") {
    return await evaluateWorktreePreservation({ ...input, conflictsWithDefault: true })
  }
  return await evaluateWorktreePreservation(input)
}

async function handlePreservedWorktree(
  branch: string,
  defaultBranch: string,
  defaultRef: string,
  pr: OpenBranchPr | null,
  cwd: string
): Promise<SwizHookOutput> {
  if (pr) return {}
  const fork = await detectForkTopology(cwd)
  return buildPreservationOutput(branch, defaultBranch, defaultRef, fork)
}

async function peerOwnershipStopOutput(
  cwd: string,
  sessionId: string | undefined,
  peers: PeerHeldFilesResult
): Promise<SwizHookOutput | null> {
  const hold = buildOwnershipHoldReason(peers)
  if (!hold) return null
  if (!peers.known) return blockStopObj(hold)
  const status = await getGitStatusV2(cwd)
  if (!status) return blockStopObj(hold)
  const ownership = await resolveSessionFileOwnershipResult(cwd, sessionId, status.lines)
  if (!hasOnlyPeerOwnedChanges(status.lines, ownership)) return blockStopObj(hold)
  return {
    systemMessage:
      `Peer sessions own every uncommitted file in this checkout: ${peers.files.slice(0, 20).join(", ")}. ` +
      "Do not switch branches or change their files. This session may stop; leave the checkout in place for its owners. " +
      "Other checks still apply to this session's own unfinished work.",
    suppressOutput: true,
  }
}

export async function evaluateStopNonDefaultBranch(input: StopHookInput): Promise<SwizHookOutput> {
  const parsed = stopHookInputSchema.parse(input)
  const cwd = parsed.cwd
  if (!cwd?.trim()) {
    return blockStopObj(buildOwnershipHoldReason({ known: false, reason: "missing-cwd" }))
  }

  if (!(await isGitRepoForHookPayload(parsed, cwd))) return {}

  const [branch, defaultBranch] = await Promise.all([
    git(["branch", "--show-current"], cwd),
    getDefaultBranch(cwd),
  ])
  if (!branch) return {}
  if (isDefaultBranch(branch, defaultBranch)) return {}

  const peerHeldFiles = await resolvePeerHeldFiles(cwd, parsed.session_id)
  const ownershipOutput = await peerOwnershipStopOutput(cwd, parsed.session_id, peerHeldFiles)
  if (ownershipOutput) return ownershipOutput
  if ((await cleanPeerBranch(parsed)) === branch) {
    return { systemMessage: peerBranchGuidance(branch), suppressOutput: true }
  }

  const result = (await deferGithubAdvice(parsed))
    ? deferredGithubCheck
    : await optionalGithubCheck(() =>
        evaluateBranchPrs(input, cwd, branch, defaultBranch, peerHeldFiles)
      )
  const output =
    result === deferredGithubCheck
      ? await deferredBranchOutput(input, cwd, branch, defaultBranch, peerHeldFiles)
      : result
  return pauseForBackgroundAgent(input, branch, output)
}

/** The agent resumes when its background agents finish, and they may still be using this branch. */
function pauseForBackgroundAgent(
  input: StopHookInput,
  branch: string,
  output: SwizHookOutput
): SwizHookOutput {
  if (!("decision" in output) || output.decision !== "block") return output
  if (!hasRunningBackgroundAgent(input)) return output
  return {
    systemMessage:
      `Background agents are still running, so you may stop on '${branch}' for now. ` +
      "This check is postponed, not cleared: finish or leave the branch once they are done.",
    suppressOutput: true,
  }
}

async function deferredBranchOutput(
  input: StopHookInput,
  cwd: string,
  branch: string,
  defaultBranch: string,
  peerHeldFiles: PeerHeldFilesResult
): Promise<SwizHookOutput> {
  if (isBranchGateRelaxed(input, { known: false, pr: null })) return {}
  if ((await readProjectSettings(cwd))?.trunkMode)
    return buildTrunkModeOutput(branch, defaultBranch, peerHeldFiles)
  if ((await resolveWorktreePreservation(cwd, branch, defaultBranch, null)).preserveViaPr) return {}
  return blockStopObj(
    `The local branch gate requires '${defaultBranch}'. Hosted PR status is unverified. Preserve '${branch}' and return to '${defaultBranch}' when the checkout is clean.`
  )
}

async function findLinkedCheckout(cwd: string, branch: string) {
  const trees = await listWorktrees(cwd)
  const primary = trees[0]
  if (!primary?.head || primary.bare || primary.prunable) return null
  const root = await realpath(findGitWorkTree(cwd) ?? cwd)
  const source = trees.slice(1).find((tree) => tree.path === root && tree.branch === branch)
  return source?.head && !source.prunable ? { primary, source } : null
}

/** The primary checkout already occupies trunk. Never evict it to satisfy a stop. */
async function linkedTrunkOutput(
  input: StopHookInput,
  cwd: string,
  branch: string
): Promise<SwizHookOutput | null> {
  const checkouts = await findLinkedCheckout(cwd, branch)
  if (!checkouts) return null
  const { primary, source } = checkouts
  if ((await recoveryPolicy(input, primary, source)) !== "trunk") return null
  if (primary.branch !== (await getDefaultBranch(primary.path))) return null
  const problem = await checkCheckout(source, true)
  if (problem) return blockStopObj(problem)
  const step = await linkedTrunkStep(primary, source)
  if (!step) return {}
  return blockStopObj([step.detail, step.next].filter(Boolean).join("\n"))
}

async function evaluateBranchPrs(
  input: StopHookInput,
  cwd: string,
  branch: string,
  defaultBranch: string,
  peerHeldFiles: PeerHeldFilesResult
): Promise<SwizHookOutput | typeof deferredGithubCheck> {
  const prState = await getOpenBranchPrState(branch, cwd)
  if (prState === deferredGithubCheck) return deferredGithubCheck
  const pr = prState.pr
  // Only replace an existing block. Never infer the absence of a PR during an outage.
  if (!pr && !isBranchGateRelaxed(input, prState) && (prState.known || !(await getRepoSlug(cwd)))) {
    const linked = await linkedTrunkOutput(input, cwd, branch).catch(() => null)
    if (linked) return linked
  }
  const mergedBlock = prState.known
    ? await resolveMergedPrBlock(branch, defaultBranch, pr, cwd)
    : null
  if (mergedBlock) return mergedBlock
  if (isBranchGateRelaxed(input, prState)) return {}

  return await evaluateUnmergedFeatureBranch(cwd, branch, defaultBranch, pr, peerHeldFiles)
}

/**
 * True when the gate setting or a restricted continuation mode may skip the block.
 * A branch proven to have no open PR is never relaxed: open one, or switch back.
 */
export function isBranchGateRelaxed(input: StopHookInput, prState: OpenBranchPrState): boolean {
  if (prState.known && !prState.pr) return false
  return !isNonDefaultBranchGateEnabled(input) || isRestrictedStopContinuation(input)
}

/** Commit/delivery stop modes keep this hook only for the merged-PR and no-PR blocks. */
function isRestrictedStopContinuation(input: StopHookInput): boolean {
  const mode = input._stopContinuationMode
  return mode === "commit" || mode === "delivery"
}

/** Payload-supplied gate value; defaults to enabled when dispatch did not inject settings. */
function isNonDefaultBranchGateEnabled(input: StopHookInput): boolean {
  const settings = (input as Record<string, unknown>)._effectiveSettings as
    | { nonDefaultBranchGate?: unknown }
    | undefined
  return settings?.nonDefaultBranchGate !== false
}

async function evaluateUnmergedFeatureBranch(
  cwd: string,
  branch: string,
  defaultBranch: string,
  pr: OpenBranchPr | null,
  peerHeldFiles: PeerHeldFilesResult
): Promise<SwizHookOutput> {
  const trunkMode = (await readProjectSettings(cwd))?.trunkMode === true
  if (trunkMode) return buildTrunkModeOutput(branch, defaultBranch, peerHeldFiles, pr)

  const preservation = await resolveWorktreePreservation(cwd, branch, defaultBranch, pr)

  if (preservation.preserveViaPr) {
    return await handlePreservedWorktree(branch, defaultBranch, preservation.defaultRef, pr, cwd)
  }

  if (!pr && !(await getRepoSlug(cwd))) {
    return blockStopObj(
      `Preserve '${branch}' and inspect git remote -v. No GitHub destination is confirmed. ` +
        `For local work, integrate the intended commits in the '${defaultBranch}' checkout under project policy. ` +
        returnToDefault(defaultBranch)
    )
  }

  const fork = await detectForkTopology(cwd)
  return blockStopObj(
    buildStandardFeatureBranchReason(branch, defaultBranch, pr, fork, peerHeldFiles)
  )
}

const stopNonDefaultBranch: SwizStopHook = {
  name: "stop-non-default-branch",
  event: "stop",
  timeout: 10,

  run(input) {
    return evaluateStopNonDefaultBranch(input)
  },
}

export default stopNonDefaultBranch

if (import.meta.main) {
  await runSwizHookAsMain(stopNonDefaultBranch)
}
