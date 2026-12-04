#!/usr/bin/env bun

// PreToolUse hook: Enforce a minimum visibility period before PR merges.
//
// Detects two merge vectors:
//   1. `gh pr merge` — the standard GitHub CLI merge command
//   2. `git merge <branch>` — raw git merge that could bypass the PR workflow
//
// For both, fetches the PR's createdAt timestamp. If the PR has been open for
// less than the configured grace period (10 minutes), the merge is blocked with
// a message directing the agent to work on other tasks.
//
// Rationale: gives team members time to review or raise concerns before a PR
// is merged, preventing premature merges that bypass team visibility.
//
// Dual-mode: SwizToolHook + runSwizHookAsMain.

import { getCollaborationModePolicy } from "../src/collaboration-policy.ts"
import { githubVerificationCooldownMessage } from "../src/gh-call-window.ts"
import {
  getRepoSlug,
  ghJsonViaDaemon as ghJson,
  ghJson as ghJsonDirect,
  git,
} from "../src/git-helpers.ts"
import { getIssueStore, getIssueStoreReader } from "../src/issue-store.ts"
import {
  preToolUseAllow,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizToolHook,
} from "../src/SwizHook.ts"
import { toolHookInputSchema } from "../src/schemas.ts"
import { getEffectiveSwizSettings, readProjectSettings, readSwizSettings } from "../src/settings.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import {
  extractMergeBranch,
  extractPrNumber,
  GIT_MERGE_RE,
  getDefaultBranch,
  isPullRequestMergeCommand,
} from "../src/utils/git-utils.ts"

/** Format milliseconds as "Xm Ys". */
export function formatRemaining(ms: number): string {
  const totalSeconds = Math.ceil(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes === 0) return `${seconds}s`
  return `${minutes}m ${seconds}s`
}

function buildMergeBlockReason(remaining: string, graceMinutes: number): string {
  return (
    `BLOCKED: PR is in its visibility grace period (${remaining} remaining).\n\n` +
    `PRs must be open for at least ${graceMinutes} minutes before merging to give ` +
    `team members time to review or raise concerns.\n\n` +
    `Do not wait or retry — move on to your next task or issue. ` +
    `The merge will be allowed after the grace period expires.`
  )
}

const PR_AGE_UNAVAILABLE =
  "The required PR age could not be verified. Check the target pull request with swiz gh pr view --json createdAt before retrying the merge."

function checkPrAge(
  createdAtStr: string,
  gracePeriodMs: number,
  graceMinutes: number
): SwizHookOutput | null {
  const createdAt = new Date(createdAtStr).getTime()
  if (Number.isNaN(createdAt)) return preToolUseDeny(PR_AGE_UNAVAILABLE)

  const elapsed = Date.now() - createdAt

  if (elapsed < gracePeriodMs) {
    const remaining = formatRemaining(gracePeriodMs - elapsed)
    return preToolUseDeny(buildMergeBlockReason(remaining, graceMinutes))
  }
  return null
}

async function fetchGhPrMergeCreatedAt(
  prNumber: string | null,
  cwd: string
): Promise<string | null> {
  const repo = await getRepoSlug(cwd)
  if (!repo) return null

  if (prNumber) {
    const cached = await getIssueStoreReader().getPullRequest<{ createdAt: string }>(
      repo,
      parseInt(prNumber, 10)
    )
    if (cached?.createdAt) return cached.createdAt
  }

  const viewArgs = prNumber
    ? [
        "pr",
        "view",
        prNumber,
        "--json",
        "number,title,state,headRefName,author,reviewDecision,mergeable,url,createdAt,updatedAt",
      ]
    : [
        "pr",
        "view",
        "--json",
        "number,title,state,headRefName,author,reviewDecision,mergeable,url,createdAt,updatedAt",
      ]
  const pr = await ghJson<{ number: number; createdAt: string }>(viewArgs, cwd)
  if (pr) {
    getIssueStore().upsertPullRequests(repo, [pr])
  }
  return pr?.createdAt ?? null
}

async function evaluateGhPrMerge(
  command: string,
  cwd: string,
  gracePeriodMs: number,
  graceMinutes: number
): Promise<SwizHookOutput | null> {
  const prNumber = extractPrNumber(command)
  const createdAtStr = await fetchGhPrMergeCreatedAt(prNumber, cwd)
  if (!createdAtStr) return preToolUseDeny(PR_AGE_UNAVAILABLE)
  return checkPrAge(createdAtStr, gracePeriodMs, graceMinutes)
}

async function checkGitMergeBranch(command: string, cwd: string): Promise<string | null> {
  const branch = extractMergeBranch(command)
  if (!branch) return null

  const branchName = branch.replace(/^origin\//, "")

  const currentBranch = await git(["branch", "--show-current"], cwd)
  const defaultBranch = await getDefaultBranch(cwd)
  if (branchName === defaultBranch || branchName === currentBranch) return null
  return branchName
}

/** Undefined means there is no applicable PR. Null means the lookup could not verify one. */
async function fetchGitMergePrCreatedAt(
  branchName: string,
  cwd: string
): Promise<string | null | undefined> {
  const branchRepo = await getRepoSlug(cwd)
  if (!branchRepo) return undefined

  const stored = await getIssueStoreReader().listPullRequests<{
    number: number
    headRefName: string
    createdAt: string
  }>(branchRepo)
  const cached = stored.find((p) => p.headRefName === branchName)
  if (cached?.createdAt) return cached.createdAt

  const prs = await ghJsonDirect<Array<{ number: number; createdAt: string }>>(
    [
      "pr",
      "list",
      "--head",
      branchName,
      "--state",
      "open",
      "--json",
      "number,title,state,headRefName,author,reviewDecision,mergeable,url,createdAt,updatedAt",
    ],
    cwd
  )
  if (!Array.isArray(prs)) return null
  const pr = prs[0]
  if (!pr) return undefined
  getIssueStore().upsertPullRequests(branchRepo, [pr])
  return pr.createdAt || null
}

async function evaluateGitMerge(
  command: string,
  cwd: string,
  gracePeriodMs: number,
  graceMinutes: number
): Promise<SwizHookOutput | null> {
  const branchName = await checkGitMergeBranch(command, cwd)
  if (!branchName) return {}

  const prCreatedAt = await fetchGitMergePrCreatedAt(branchName, cwd)
  if (prCreatedAt === undefined) return {}
  if (prCreatedAt === null) return preToolUseDeny(PR_AGE_UNAVAILABLE)

  return checkPrAge(prCreatedAt, gracePeriodMs, graceMinutes)
}

function parseCommandAndCwd(input: unknown): { command: string; cwd: string } | null {
  const parsed = toolHookInputSchema.parse(input)
  if (!isShellTool(parsed.tool_name ?? "")) return null

  const toolInput = (parsed.tool_input ?? {}) as Record<string, any>
  const command: string = String(toolInput.command ?? "")
  const cwd: string = (toolInput.cwd as string) ?? parsed.cwd ?? process.cwd()

  return { command, cwd }
}

export async function evaluatePretoolusePrAgeGate(input: unknown): Promise<SwizHookOutput> {
  const parsed = parseCommandAndCwd(input)
  if (!parsed) return {}
  const { command, cwd } = parsed

  const isGhPrMerge = isPullRequestMergeCommand(command)
  const isGitMerge = GIT_MERGE_RE.test(command)

  if (!isGhPrMerge && !isGitMerge) return {}

  const [globalSettings, projectSettings] = await Promise.all([
    readSwizSettings(),
    readProjectSettings(cwd),
  ])
  const eff = getEffectiveSwizSettings(globalSettings, null, projectSettings)

  const graceMinutes = eff.prAgeGateMinutes
  if (graceMinutes <= 0) return {}

  const policy = getCollaborationModePolicy(eff.collaborationMode)
  if (!policy.prHooksActive) return {}

  const gracePeriodMs = graceMinutes * 60 * 1000

  if (isGhPrMerge) {
    const result = await evaluateGhPrMerge(command, cwd, gracePeriodMs, graceMinutes)
    if (result) return result
  } else if (isGitMerge) {
    const result = await evaluateGitMerge(command, cwd, gracePeriodMs, graceMinutes)
    if (result) return result
  }

  return preToolUseAllow("PR age grace period has elapsed — merge allowed")
}

const pretoolusePrAgeGate: SwizToolHook = {
  name: "pretooluse-pr-age-gate",
  event: "preToolUse",
  timeout: 10,
  githubCooldownReason: () =>
    githubVerificationCooldownMessage("Checking the required PR age before merge"),

  /** Let the shared hook runner defer this remote check during GitHub API incidents. */
  run(input) {
    return evaluatePretoolusePrAgeGate(input)
  },
}

export default pretoolusePrAgeGate

if (import.meta.main) {
  await runSwizHookAsMain(pretoolusePrAgeGate)
}
