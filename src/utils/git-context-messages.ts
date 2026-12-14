import { isDefaultBranch } from "../git-helpers.ts"

export interface GitContextMessageStatus {
  branch: string
  total: number
  modified: number
  added: number
  deleted: number
  untracked: number
  lines: string[]
  ahead: number
  behind: number
  upstream: string | null
  /** True when branch.upstream is set but the remote branch no longer exists (gone). */
  upstreamGone: boolean
}

interface BranchStateSettings {
  sessionChangeCount?: number
  defaultBranch?: string
  trunkMode: boolean
  strictNoDirectMain: boolean
  collaborationMode: string
}

const BRANCH_POLICY_CONFLICT_MESSAGE =
  "Trunk mode and strict no-direct-main are both enabled. Check `swiz settings show --project` and resolve that workflow conflict before pushing. Preserve local work in place."

export const CHECK_UPSTREAM =
  "Inspect git branch -vv and git remote -v. Confirm the intended remote and branch before setting upstream tracking."

export interface GitContextLineOptions {
  /** When set, zero means that real changes remain outside this session. */
  sessionChangeCount?: number
  collaborationMode?: string
  trunkMode?: boolean
  strictNoDirectMain?: boolean
  defaultBranch?: string
  peerOnlyChanges?: boolean
  peerOwnedChanges?: boolean
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

function thisThese(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? `this ${singular}` : `these ${pluralForm}`
}

function describeUpstream(
  upstream: string | null,
  upstreamGone: boolean,
  recovering: boolean
): string {
  if (recovering && upstreamGone) return `, and upstream ${upstream} is gone.`
  if (recovering && !upstream) return " with no upstream."
  if (upstreamGone) {
    return [`, and upstream ${upstream} is gone.`, CHECK_UPSTREAM].join(" ")
  }
  if (upstream) return ` tracking ${upstream}.`
  return " with no upstream. We should set an upstream before relying on push or pull status."
}

function describeWorkingTree(
  uncommitted: number,
  peerOnlyChanges = false,
  peerOwnedChanges = false,
  preserve = false
): string {
  if (uncommitted === 0) return " The working tree is clean."
  if (peerOnlyChanges) {
    return ` ${plural(uncommitted, "uncommitted file")} belonging to other active sessions. Leave their work untouched.`
  }
  if (peerOwnedChanges) {
    return ` ${plural(uncommitted, "uncommitted file")}, including work owned by another active session. A commit is not required to stop. Leave peer files untouched.`
  }
  if (preserve) return ` ${plural(uncommitted, "uncommitted file")}.`
  return [
    ` ${plural(uncommitted, "uncommitted file")}.`,
    "We should commit these uncommitted changes before switching context or stopping.",
  ].join(" ")
}

function hasBranchPolicyConflict(options: GitContextLineOptions): boolean {
  return Boolean(options.trunkMode && options.strictNoDirectMain)
}

function requiresReviewBranch(options: GitContextLineOptions): boolean {
  return Boolean(
    options.strictNoDirectMain ||
      options.collaborationMode === "team" ||
      options.collaborationMode === "relaxed-collab"
  )
}

/** A branch decision must precede routine commit or delivery advice. */
export function branchRecoveryAdvice(
  branch: string,
  options: GitContextLineOptions,
  hasLocalWork = true
): string | null {
  if (isDetachedBranch(branch)) return null
  if (hasBranchPolicyConflict(options)) return BRANCH_POLICY_CONFLICT_MESSAGE
  const onDefault = isDefaultBranch(branch, options.defaultBranch)
  if (options.trunkMode) {
    if (onDefault || !options.defaultBranch) return null
    return (
      `Current branch is ${branch}. Trunk mode expects ${options.defaultBranch}. ` +
      "Preserve this branch and its edits. Check `git worktree list` and `gh pr list --state open`. " +
      "Continue an existing PR under its review workflow or integrate the intended work in the primary checkout. " +
      "For a linked checkout, preview committed changes with `swiz worktree mainline .`."
    )
  }
  if (!hasLocalWork || !onDefault || !requiresReviewBranch(options)) return null
  return (
    `Use a feature branch and PR for changes on ${branch}. ` +
    "Inspect `git status --short --branch` and `gh pr list --state open`. " +
    "Verify ownership and declare the target branch and integration base before moving work. " +
    "Reuse matching work or create a permitted branch that preserves your commits and edits."
  )
}

function describeSyncState(ahead: number, behind: number, recovering: boolean): string {
  if (ahead > 0 && behind > 0) {
    return [
      ` Branch has diverged: ${plural(ahead, "local commit")} not pushed`,
      `and ${plural(behind, "remote commit")} not pulled.`,
      recovering ? "" : "We should pull or rebase, resolve any conflicts, then push.",
    ]
      .join(" ")
      .trimEnd()
  }
  if (ahead > 0) {
    const guidance = recovering ? "" : ` We should push ${thisThese(ahead, "commit")}.`
    return ` ${plural(ahead, "commit")} not yet pushed.${guidance}`
  }
  if (behind > 0) {
    return ` ${plural(behind, "commit")} behind remote.${recovering ? "" : " We should pull or rebase before pushing."}`
  }
  return ""
}

export function normalizeCommitSummary(line: string): string {
  return line.replace(/\s+/g, " ").trim()
}

function describeUnpushedCommitSummaries(ahead: number, summaries: string[] = []): string {
  if (ahead <= 0 || summaries.length === 0) return ""
  const visible = summaries.map(normalizeCommitSummary).filter(Boolean).slice(0, 3)
  if (visible.length === 0) return ""
  const remaining = Math.max(0, ahead - visible.length)
  const suffix = remaining > 0 ? `; +${remaining} more` : ""
  return ` Unpushed commits: ${visible.join("; ")}${suffix}.`
}

function normalizeGitContextLineOptions(
  input: string | GitContextLineOptions | undefined
): GitContextLineOptions {
  if (typeof input === "string") return { collaborationMode: input }
  return input ?? {}
}

function describeBranchWorkflow(options: GitContextLineOptions): string {
  const defaultBranch = options.defaultBranch ?? "the default branch"

  if (options.trunkMode) {
    return (
      `Project trunk mode is authoritative: keep work on ${defaultBranch} and push directly when ready. ` +
      "Do not create a feature branch or PR because of repository ownership or collaboration heuristics."
    )
  }
  if (options.strictNoDirectMain) {
    return `Strict no-direct-main is active: use a feature branch and PR before pushing to ${defaultBranch}.`
  }
  return ""
}

function describeCollaborationPolicy(options: GitContextLineOptions): string {
  const collaborationMode = options.collaborationMode ?? "auto"
  return collaborationMode === "auto" ? "" : `Collaboration mode: ${collaborationMode}.`
}

function describeWorkflowPolicy(options: GitContextLineOptions, recovery: string | null): string {
  const parts = [
    recovery ?? describeBranchWorkflow(options),
    describeCollaborationPolicy(options),
  ].filter(Boolean)

  return parts.length > 0 ? ` ${parts.join(" ")}` : ""
}

/** Detached commits and uncommitted files need different kinds of preservation. */
export const DETACHED_HEAD_WARNING =
  "New commits won't advance a branch. Before leaving, keep needed commits reachable from a branch or tag and save your uncommitted changes separately."

/** Porcelain v2 and the daemon use different labels for a detached checkout. */
export function isDetachedBranch(branch: string): boolean {
  return branch === "(detached)" || /^detached@[a-f0-9]{7,64}$/i.test(branch)
}

/**
 * Single-line git summary for agent context (PostToolUse / status line style).
 * Produces constructive prose so the consuming model can parse it naturally.
 */
export function buildGitContextLine(
  gitStatus: GitContextMessageStatus,
  collabModeOrOptions: string | GitContextLineOptions = "auto",
  unpushedCommitSummaries: string[] = []
): string {
  const { branch, ahead, behind, upstream, upstreamGone } = gitStatus
  const options = normalizeGitContextLineOptions(collabModeOrOptions)
  const uncommitted = options.sessionChangeCount ?? gitStatus.total

  if (isDetachedBranch(branch)) {
    const files = uncommitted ? ` ${plural(uncommitted, "uncommitted file")}.` : ""
    return `HEAD is detached.${files} ${DETACHED_HEAD_WARNING}`
  }

  const recovery = branchRecoveryAdvice(branch, options, uncommitted > 0 || ahead > 0)
  let line = `On branch ${branch}`
  line += describeUpstream(upstream, upstreamGone, !!recovery)
  if (options.sessionChangeCount !== 0) {
    line += describeWorkingTree(
      uncommitted,
      options.peerOnlyChanges,
      options.peerOwnedChanges,
      !!recovery
    )
  }
  line += describeSyncState(ahead, behind, !!recovery)
  line += describeUnpushedCommitSummaries(ahead, unpushedCommitSummaries)

  line += describeWorkflowPolicy(options, recovery)

  return line
}

function describeBranchStateUncommitted(
  branch: string,
  uncommitted: number,
  effective: BranchStateSettings
): string {
  if (uncommitted <= 0) return ""
  if (effective.trunkMode) {
    return `We should commit these ${plural(uncommitted, "uncommitted file")} directly to ${branch} with /commit; trunk mode is active.`
  }
  return `We should commit these ${plural(uncommitted, "uncommitted file")} with /commit before switching branches or stopping.`
}

function describeBranchStateAhead(
  branch: string,
  ahead: number,
  effective: BranchStateSettings
): string {
  if (ahead <= 0) return ""
  if (effective.trunkMode) {
    return `We should push ${thisThese(ahead, "commit")} to ${branch} with /push.`
  }
  if (effective.collaborationMode === "team") {
    return `We should open a PR for these ${plural(ahead, "local commit")}; team collaboration mode does not expect a direct push.`
  }
  return `We should push ${thisThese(ahead, "commit")} with /push when ready.`
}

function describeBranchStateBehind(behind: number): string {
  if (behind <= 0) return ""
  return `We should pull or rebase the ${plural(behind, "remote commit")} before pushing. If conflicts appear, resolve them before continuing.`
}

export function buildBranchStateSystemMessage(
  gitStatus: GitContextMessageStatus,
  effective: BranchStateSettings
): string {
  const { branch, ahead, behind } = gitStatus
  const uncommitted = effective.sessionChangeCount ?? gitStatus.total
  if (isDetachedBranch(branch)) return DETACHED_HEAD_WARNING
  const recovery = branchRecoveryAdvice(branch, effective, uncommitted > 0 || ahead > 0)
  if (recovery) return recovery
  const parts = [
    describeBranchStateUncommitted(branch, uncommitted, effective),
    describeBranchStateAhead(branch, ahead, effective),
    describeBranchStateBehind(behind),
  ].filter(Boolean)

  return parts.join(" ")
}

export function buildConstructiveGitSummary(
  gitStatus: GitContextMessageStatus,
  upstream: string
): string {
  const { total, ahead, behind, branch } = gitStatus
  const parts: string[] = []

  if (total > 0) {
    parts.push(`We should commit these ${plural(total, "uncommitted change")} before stopping.`)
  }

  if (ahead > 0 && behind > 0) {
    parts.push(
      `Branch '${branch}' has local commits and remote commits out of sync with '${upstream}'. We should pull or rebase, resolve any conflicts, then push.`
    )
  } else if (behind > 0) {
    parts.push(
      `Branch '${branch}' is behind '${upstream}'. We should pull or rebase before pushing.`
    )
  } else if (ahead > 0) {
    parts.push(`We should push ${thisThese(ahead, "commit")} to '${upstream}'.`)
  }

  return parts.join(" ")
}

export function buildUncommittedReason(
  status: GitContextMessageStatus,
  upstream: string,
  behind: number
): string {
  const { total, modified, added, deleted, untracked, lines, branch } = status

  const summary = [
    modified > 0 ? `${modified} modified` : "",
    added > 0 ? `${added} added` : "",
    deleted > 0 ? `${deleted} deleted` : "",
    untracked > 0 ? `${untracked} untracked` : "",
  ]
    .filter(Boolean)
    .join(", ")

  let reason = `Uncommitted changes detected: ${summary} (${total} file(s))\n\n`
  reason += "Files with changes:\n"
  reason += lines
    .slice(0, 20)
    .map((l) => `  ${l}`)
    .join("\n")
  if (total > 20) reason += `\n  ... and ${total - 20} more file(s)`
  reason += "\n\n"
  reason +=
    "Review git status --short and git diff to confirm ownership. Preserve peer and unidentified changes in place. " +
    "Once on a permitted branch, use /commit only for paths you have verified are yours.\n\n"

  if (behind > 0) {
    reason += `Branch '${branch}' is also ${behind} commit(s) behind '${upstream}'. Verify tracking before syncing.\n\n`
  }

  return reason
}

export function describeRemoteState(
  branch: string,
  upstream: string,
  ahead: number,
  behind: number
): string {
  if (behind > 0 && ahead > 0) {
    return (
      `Branch '${branch}' has diverged from '${upstream}'.\n` +
      `  ${ahead} local commit(s) not yet pushed\n` +
      `  ${behind} remote commit(s) not yet pulled\n\n`
    )
  }
  if (behind > 0) {
    return `Branch '${branch}' is ${behind} commit(s) behind '${upstream}'.\n\n`
  }
  return `Unpushed commits on branch '${branch}': ${ahead} commit(s) ahead of '${upstream}'.\n\n`
}

export function selectTaskSubject(hasUncommitted: boolean, _ahead: number, behind: number): string {
  if (hasUncommitted) return "Commit uncommitted changes"
  if (behind > 0) return "Pull remote changes before pushing"
  return "Push branch to remote"
}

export function buildTaskDesc(opts: {
  cwd: string
  hasUncommitted: boolean
  branch: string
  upstream: string
  behind: number
  ahead: number
}): string {
  const { cwd, hasUncommitted, branch, upstream, behind, ahead } = opts
  return [
    hasUncommitted && `Git repository has uncommitted changes at ${cwd}.`,
    behind > 0 && `Branch '${branch}' is ${behind} commit(s) behind '${upstream}'.`,
    ahead > 0 && `Branch has ${ahead} unpushed commit(s) ahead of '${upstream}'.`,
    "Complete the action plan before stopping.",
  ]
    .filter(Boolean)
    .join(" ")
}
