#!/usr/bin/env bun

// PreToolUse hook: Enforce scope-based push policy for the default branch.
// Classifies changes as trivial (typos, small fixes, docs) or non-trivial (features, refactors).
// Blocks non-trivial work on the default branch in collaborative repositories.
// Trivial work is allowed directly to the default branch in solo projects.
//
// Dual-mode: SwizToolHook + runSwizHookAsMain.

import { detectProjectCollaborationPolicy } from "../src/collaboration-policy.ts"
import {
  detectForkTopology,
  forkPrCreateCmd,
  forkPushCmd,
  getRepoSlug,
  ghJsonViaDaemon,
  git,
} from "../src/git-helpers.ts"
import { getIssueStoreReader } from "../src/issue-store.ts"
import type { PrBranchDetail } from "../src/pr-branch-detail.ts"
import {
  preToolUseAllow,
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizToolHook,
} from "../src/SwizHook.ts"
import { type ToolHookInput, toolHookInputSchema } from "../src/schemas.ts"
import {
  getEffectiveSwizSettings,
  readProjectSettings,
  readSwizSettings,
  resolvePolicy,
} from "../src/settings.ts"
import { isShellTool } from "../src/tool-matchers.ts"
import {
  classifyChangeScope,
  extractPrNumber,
  getDefaultBranch,
  isDefaultBranch,
  isPullRequestMergeCommand,
  parseGitStatSummary,
} from "../src/utils/git-utils.ts"
import { escapeRegex, GIT_GLOBAL_OPTS } from "../src/utils/shell-patterns.ts"

export interface MainBranchScopeGateDeps {
  detectProjectCollaborationPolicy: typeof detectProjectCollaborationPolicy
  getEffectiveSwizSettings: typeof getEffectiveSwizSettings
  getDefaultBranch: typeof getDefaultBranch
  getIssueStoreReader: typeof getIssueStoreReader
  getRepoSlug: typeof getRepoSlug
  ghJsonViaDaemon: typeof ghJsonViaDaemon
  git: typeof git
  readProjectSettings: typeof readProjectSettings
  readSwizSettings: typeof readSwizSettings
  resolvePolicy: typeof resolvePolicy
}

const DEFAULT_DEPS: MainBranchScopeGateDeps = {
  detectProjectCollaborationPolicy,
  getEffectiveSwizSettings,
  getDefaultBranch,
  getIssueStoreReader,
  getRepoSlug,
  ghJsonViaDaemon,
  git,
  readProjectSettings,
  readSwizSettings,
  resolvePolicy,
}

function mergeDeps(overrides: Partial<MainBranchScopeGateDeps> = {}): MainBranchScopeGateDeps {
  return { ...DEFAULT_DEPS, ...overrides }
}

function isShellHookInput(input: ToolHookInput): boolean {
  return Boolean(input.tool_name) && isShellTool(input.tool_name ?? "")
}

function buildRepoContext(isCollaborative: boolean, signals: string[]): string {
  return isCollaborative
    ? `a collaborative repository.\n\nCollaboration signals:\n${signals.map((s) => `  - ${s}`).join("\n")}`
    : "a solo repository with strict-no-direct-main enabled."
}

function getCommandAndCwd(hookInput: ToolHookInput): { command: string; cwd: string } {
  const cmd = hookInput.tool_input?.command
  const commandStr = typeof cmd === "string" ? cmd : ""

  let cwdStr = hookInput.cwd
  if (!cwdStr || typeof cwdStr !== "string") {
    const tiCwd = hookInput.tool_input?.cwd
    cwdStr = typeof tiCwd === "string" ? tiCwd : process.cwd()
  }

  return { command: commandStr, cwd: cwdStr }
}

interface PushDenialReasonArgs {
  scopeDescription: string
  fileCount: number
  totalLinesChanged: number
  owner: string
  repo: string
  defaultBranch: string
  repoContext: string
  fork: any
}

function buildPushDenialReason(args: PushDenialReasonArgs): string {
  return `
Non-trivial changes to '${args.defaultBranch}' in ${args.repoContext}

Change scope: ${args.scopeDescription} (${args.fileCount} files, ${args.totalLinesChanged} lines)
Repository: ${args.owner}/${args.repo}

For substantive work, use the feature branch workflow:
  1. Check git status --short --branch and gh pr list --state open. Verify the integration base and declare it with the target branch.
  2. Preserve your commits on a permitted feature branch. Use /push for that branch, for example ${forkPushCmd("feat/description", args.fork)}.
  3. Check for an existing PR. If needed, use /pr-open with the verified base. Only if the base is '${args.defaultBranch}', use ${forkPrCreateCmd(args.defaultBranch, args.fork)}.
  4. Wait for review and approval before /pr-qa-and-merge.

This ensures code review, CI validation, and team coordination.
`
}

interface ScopePolicyArgs {
  isCollaborative: boolean
  strictMode: boolean
  isDocsOnly: boolean
  isTrivial: boolean
  scopeDescription: string
  fileCount: number
  totalLinesChanged: number
  defaultBranch: string
}

function checkScopeAndPolicy(args: ScopePolicyArgs): SwizHookOutput | null {
  if (!args.isCollaborative && !args.strictMode) {
    return preToolUseAllow(
      `Continue in solo-repo push policy: strict-no-direct-main is disabled and '${args.defaultBranch}' accepts ${args.scopeDescription}.`
    )
  }

  if (args.isDocsOnly || args.isTrivial) {
    return preToolUseAllow(
      `Continue in scoped default-branch push mode: ${args.scopeDescription} (${args.fileCount} files, ${args.totalLinesChanged} lines) is within policy for '${args.defaultBranch}'.`
    )
  }

  return null
}

async function resolveDiffRange(
  cwd: string,
  remoteRef: string,
  deps: MainBranchScopeGateDeps
): Promise<string> {
  const isShallow = await deps.git(["rev-parse", "--is-shallow-repository"], cwd)
  if (isShallow === "true") {
    await deps.git(["fetch", "--unshallow", "origin"], cwd)
  }

  if ((await deps.git(["rev-parse", "--verify", remoteRef], cwd)) !== "") {
    return `${remoteRef}..HEAD`
  }

  const mergeBase = await deps.git(["merge-base", remoteRef, "HEAD"], cwd)
  if (mergeBase) {
    return `${mergeBase}..HEAD`
  }

  if ((await deps.git(["rev-parse", "--verify", "HEAD~1"], cwd)) !== "") {
    return "HEAD~1..HEAD"
  }

  const countStr = await deps.git(["rev-list", "--count", "HEAD"], cwd)
  const count = parseInt(countStr, 10)
  if (count > 1) {
    return `HEAD~${count - 1}..HEAD`
  }

  return ""
}

/** Production branches that require PR-based workflow (no direct gh pr merge). */
const PRODUCTION_BRANCHES = new Set(["main", "master", "prod", "production"])

/** Integration branches where direct merges are part of the promotion workflow. */
const INTEGRATION_BRANCHES = new Set([
  "dev",
  "develop",
  "staging",
  "next",
  "release",
  "integration",
])

function isProductionBranch(branch: string): boolean {
  return PRODUCTION_BRANCHES.has(branch.toLowerCase())
}

function isIntegrationBranch(branch: string): boolean {
  return INTEGRATION_BRANCHES.has(branch.toLowerCase())
}

/** Returns the PR's base (target) branch, or empty string on failure. */
async function getPrBaseBranch(
  prNumber: string,
  cwd: string,
  deps: MainBranchScopeGateDeps
): Promise<string | null> {
  // Try IssueStore cache first (synced via issue-store-sync, includes baseRefName)
  try {
    const repoSlug = await deps.getRepoSlug(cwd)
    if (repoSlug) {
      const reader = deps.getIssueStoreReader()
      const pr = await reader.getPullRequest<{ baseRefName?: string }>(
        repoSlug,
        parseInt(prNumber, 10)
      )
      if (pr?.baseRefName) return pr.baseRefName
    }
  } catch {
    // IssueStore unavailable — fall through to API
  }

  // Fallback: query the GitHub API directly
  const repoSlug = await deps.getRepoSlug(cwd)
  if (!repoSlug) return null
  try {
    const result = await deps.ghJsonViaDaemon<{ base?: { ref?: string } }>(
      ["api", `repos/${repoSlug}/pulls/${prNumber}`],
      cwd
    )
    return result?.base?.ref ?? null
  } catch {
    return null
  }
}

interface PrMergeability {
  mergeable: boolean
  statusContext: string
}

function evaluateCachedMergeBlock(detail: PrBranchDetail | null): PrMergeability | null {
  if (!detail) return null
  const reviewDecision = detail.reviewDecision ?? ""
  const mergeableStatus = detail.mergeable ?? "UNKNOWN"
  if (mergeableStatus === "CONFLICTING") {
    return {
      mergeable: false,
      statusContext: `CONFLICTING, review: ${reviewDecision || "none"}`,
    }
  }
  if (reviewDecision === "CHANGES_REQUESTED") {
    return {
      mergeable: false,
      statusContext: `${mergeableStatus}, review: changes requested`,
    }
  }
  return null
}

async function getCachedMergeBlock(
  repoSlug: string,
  prNumber: string,
  deps: MainBranchScopeGateDeps
): Promise<PrMergeability | null> {
  try {
    const reader = deps.getIssueStoreReader()
    const cachedPr = await reader.getPullRequest<{ headRefName?: string }>(
      repoSlug,
      Number(prNumber)
    )
    if (!cachedPr?.headRefName) return null
    const detail = await reader.getPrBranchDetail(repoSlug, cachedPr.headRefName)
    return evaluateCachedMergeBlock(detail)
  } catch {
    return null
  }
}

function reviewsSatisfyRepositoryPolicy(reviewDecision: string | null | undefined): boolean {
  return reviewDecision === "APPROVED" || reviewDecision === "" || reviewDecision === null
}

async function getLiveMergeability(
  repoSlug: string,
  prNumber: string,
  cwd: string,
  deps: MainBranchScopeGateDeps
): Promise<PrMergeability> {
  try {
    const result = await deps.ghJsonViaDaemon<{
      mergeStateStatus?: string
      mergeable?: string
      reviewDecision?: string | null
    }>(
      [
        "pr",
        "view",
        prNumber,
        "--repo",
        repoSlug,
        "--json",
        "mergeStateStatus,mergeable,reviewDecision",
      ],
      cwd
    )

    const mergeStateStatus = result?.mergeStateStatus ?? "UNKNOWN"
    const isMergeable = result?.mergeable === "MERGEABLE"
    const reviewDecision = result?.reviewDecision
    // GitHub's aggregate review decision reflects the applicable repository
    // requirements. Empty/null means no review is required, not pending approval.
    // Missing or unrecognized fields still fail closed.
    const reviewsSatisfied = reviewsSatisfyRepositoryPolicy(reviewDecision)
    const canMerge = isMergeable && mergeStateStatus === "CLEAN" && reviewsSatisfied
    return {
      mergeable: canMerge,
      statusContext: `${mergeStateStatus}, review: ${reviewDecision === undefined ? "unknown" : reviewDecision || "not required"}`,
    }
  } catch {
    return { mergeable: false, statusContext: "Could not fetch PR status from GitHub" }
  }
}

/** Returns the PR's mergeable status and required review state. */
async function getPrMergeability(
  prNumber: string,
  cwd: string,
  deps: MainBranchScopeGateDeps
): Promise<PrMergeability> {
  const repoSlug = await deps.getRepoSlug(cwd)
  if (!repoSlug) return { mergeable: false, statusContext: "Could not determine repository" }

  // Cache fast-path: definite blocks (conflicts, CHANGES_REQUESTED) can be
  // decided without a live API round-trip. Only the "looks good" path needs
  // REST accuracy for branch-protection/required-CI checks via mergeStateStatus.
  const cachedBlock = await getCachedMergeBlock(repoSlug, prNumber, deps)
  if (cachedBlock) return cachedBlock

  // `gh pr view` exposes the GraphQL merge-state fields used below. The REST
  // pull response uses different names and does not include reviewDecision.
  return await getLiveMergeability(repoSlug, prNumber, cwd, deps)
}

async function getMergePolicyContext(cwd: string, deps: MainBranchScopeGateDeps) {
  const collaboration = await deps.detectProjectCollaborationPolicy(cwd)
  if (!collaboration.repoOwner || !collaboration.repoName) return null
  const globalSettings = await deps.readSwizSettings()
  const effectiveSettings = deps.getEffectiveSwizSettings(
    globalSettings,
    null,
    await deps.readProjectSettings(cwd)
  )
  return {
    isCollaborative: collaboration.isCollaborative,
    owner: collaboration.repoOwner,
    repo: collaboration.repoName,
    signals: collaboration.signals,
    strictMode: effectiveSettings.strictNoDirectMain,
  }
}

function getBaseBranchPolicyResult(
  baseBranch: string,
  defaultBranch: string
): SwizHookOutput | null {
  if (isIntegrationBranch(baseBranch)) {
    return preToolUseAllow(
      `Continue in promotion-merge mode: integration branch '${baseBranch}' is approved for direct promotion workflow merges.`
    )
  }
  if (!isProductionBranch(baseBranch) && baseBranch !== defaultBranch) {
    return preToolUseAllow(
      `Continue in non-production merge mode: '${baseBranch}' is outside production branch policy.`
    )
  }
  return null
}

async function handlePrMerge(
  command: string,
  cwd: string,
  defaultBranch: string,
  deps: MainBranchScopeGateDeps
): Promise<SwizHookOutput | null> {
  const policy = await getMergePolicyContext(cwd, deps)
  if (!policy) return null
  if (!policy.isCollaborative && !policy.strictMode) return null

  const prNumber = extractPrNumber(command)
  if (!prNumber) return null

  const baseBranch = await getPrBaseBranch(prNumber, cwd, deps)

  if (baseBranch === null) {
    return preToolUseDeny(`
Pull Request verification failed.

Could not determine the target branch for PR #${prNumber} (GitHub API request failed).
Please verify the PR number and your network connection, then try again.
`)
  }

  const baseBranchResult = getBaseBranchPolicyResult(baseBranch, defaultBranch)
  if (baseBranchResult) return baseBranchResult

  // Require GitHub's merge requirements, not approval inferred from collaboration.
  const prStatus = await getPrMergeability(prNumber, cwd, deps)

  if (prStatus.mergeable) {
    return preToolUseAllow(
      `Continue in repository-policy-merge mode: PR #${prNumber} satisfies GitHub's merge requirements (${prStatus.statusContext}).`
    )
  }

  const prRef = prNumber ? `PR #${prNumber}` : "this PR"
  const repoContext = buildRepoContext(policy.isCollaborative, policy.signals)

  return preToolUseDeny(`
Merging ${prRef} via \`gh pr merge\` is currently blocked in ${repoContext}

The PR does not currently satisfy GitHub's merge requirements (${prStatus.statusContext}).
Merges to '${baseBranch}' require a clean, mergeable PR and any reviews required by repository policy.

Resolve outstanding required checks, reviews, or conflicts. Use /pr-qa-and-merge before retrying an authorized merge.
If status could not be fetched, restore GitHub access and retry.

Repository: ${policy.owner}/${policy.repo}
`)
}

async function handlePushMatch(
  pushMatch: RegExpMatchArray,
  cwd: string,
  defaultBranch: string,
  deps: MainBranchScopeGateDeps
): Promise<SwizHookOutput | null> {
  const checkedOutBranch = await deps.git(["branch", "--show-current"], cwd)
  const currentBranch = checkedOutBranch || pushMatch[1]!

  if (!isDefaultBranch(currentBranch, defaultBranch)) return null

  const remoteRef = `origin/${currentBranch}`
  const diffRange = await resolveDiffRange(cwd, remoteRef, deps)
  const fork = await detectForkTopology(cwd)

  if (!diffRange) {
    return preToolUseDeny(`
Push blocked: could not determine diff range for change analysis.

No valid comparison ref found (tried origin/${currentBranch}, merge-base, HEAD~N, local history).
This typically means the repository has only one commit and no remote tracking branch.

Remediation:
  1. Verify the remote is configured: git remote -v
  2. Fetch remote refs: git fetch origin
  3. Check git branch -r. An empty remote needs an authorized initial base before a PR is possible.
  4. Once a base exists, verify the target and use /push on the permitted branch, then /pr-open if needed.
`)
  }

  const diffStat = await deps.git(["diff", diffRange, "--stat"], cwd)
  const diffFiles = await deps.git(["diff", "--name-only", diffRange], cwd)
  const changedFiles = diffFiles.trim().split("\n").filter(Boolean)

  const projectSettings = await deps.readProjectSettings(cwd)
  const policy = deps.resolvePolicy(projectSettings)

  const {
    statParsingFailed,
    isTrivial,
    isDocsOnly,
    scopeDescription,
    fileCount,
    totalLinesChanged,
  } = classifyChangeScope(parseGitStatSummary(diffStat), changedFiles, {
    trivialMaxFiles: policy.trivialMaxFiles,
    trivialMaxLines: policy.trivialMaxLines,
  })

  const collaboration = await deps.detectProjectCollaborationPolicy(cwd)
  const owner = collaboration.repoOwner
  const repo = collaboration.repoName
  if (!owner || !repo) return null
  const isCollaborative = collaboration.isCollaborative

  const globalSettings = await deps.readSwizSettings()
  const effectiveSettings = deps.getEffectiveSwizSettings(globalSettings, null, projectSettings)
  const strictMode = effectiveSettings.strictNoDirectMain

  const policyResult = checkScopeAndPolicy({
    isCollaborative,
    strictMode,
    isDocsOnly,
    isTrivial,
    scopeDescription,
    fileCount,
    totalLinesChanged,
    defaultBranch,
  })
  if (policyResult) return policyResult

  if (statParsingFailed) {
    return preToolUseDeny(`
Push blocked: git diff --stat could not be parsed, but ${changedFiles.length} file(s) were detected via --name-only.

Scope: ${scopeDescription}
Repository: ${owner}/${repo}
Detected files:
${changedFiles.map((f) => `  - ${f}`).join("\n")}

This is a fail-closed guard — when change scope cannot be determined, the push is blocked to prevent unreviewed changes.

Remediation:
  1. Run: git diff --stat origin/${currentBranch}..HEAD
  2. Verify the output shows a summary line (e.g. "3 files changed, 10 insertions(+)")
  3. If the summary is missing or malformed, check for binary-only or rename-only changes
  4. Check existing PRs and declare the target branch and integration base before moving work.
  5. Preserve these commits on the permitted branch. Use /push, then /pr-open only if needed.
`)
  }

  return preToolUseDeny(
    buildPushDenialReason({
      scopeDescription,
      fileCount,
      totalLinesChanged,
      owner,
      repo,
      defaultBranch,
      repoContext: buildRepoContext(isCollaborative, collaboration.signals),
      fork,
    })
  )
}

export async function evaluatePretooluseMainBranchScopeGate(
  input: unknown,
  depsOverride: Partial<MainBranchScopeGateDeps> = {}
): Promise<SwizHookOutput> {
  const deps = mergeDeps(depsOverride)
  const hookInput = toolHookInputSchema.parse(input) as ToolHookInput
  if (!isShellHookInput(hookInput)) return {}

  const { command, cwd } = getCommandAndCwd(hookInput)
  const prMergeMatch = isPullRequestMergeCommand(command)

  const trunkModeSettings = await deps.readProjectSettings(cwd)
  if (trunkModeSettings?.trunkMode) {
    if (prMergeMatch) {
      return preToolUseAllow(
        "Continue in trunk-mode merge policy: reviewer approval is not required; GitHub remains authoritative for mergeability, checks, and branch protection."
      )
    }
    return preToolUseAllow(
      "Continue in trunk-mode push policy: direct pushes to the default branch are allowed."
    )
  }

  const defaultBranch = await deps.getDefaultBranch(cwd)

  const pushToDefaultRe = new RegExp(
    `\\bgit\\s+${GIT_GLOBAL_OPTS}push\\s+(?:-\\w+\\s+)*origin\\s+(${escapeRegex(defaultBranch)})\\b`
  )

  const pushMatch = command.match(pushToDefaultRe)
  if (pushMatch) {
    const result = await handlePushMatch(pushMatch, cwd, defaultBranch, deps)
    if (result) return result
  }

  if (prMergeMatch) {
    const result = await handlePrMerge(command, cwd, defaultBranch, deps)
    if (result) return result
  }

  return {}
}

const pretooluseMainBranchScopeGate: SwizToolHook = {
  name: "pretooluse-main-branch-scope-gate",
  event: "preToolUse",
  timeout: 10,
  run(input) {
    return evaluatePretooluseMainBranchScopeGate(input)
  },
}

export default pretooluseMainBranchScopeGate

if (import.meta.main) {
  await runSwizHookAsMain(pretooluseMainBranchScopeGate)
}
