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
  trunkMode: boolean
  strictNoDirectMain: boolean
  collaborationMode: string
}

const BRANCH_POLICY_CONFLICT_MESSAGE =
  "Trunk mode and strict no-direct-main are both enabled; we should resolve that workflow conflict before pushing."

export interface GitContextLineOptions {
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

function describeUpstream(upstream: string | null, upstreamGone: boolean): string {
  if (upstreamGone) {
    return [
      `, and upstream ${upstream} is gone.`,
      "We should choose a new upstream or push this branch again.",
    ].join(" ")
  }
  if (upstream) return ` tracking ${upstream}.`
  return " with no upstream. We should set an upstream before relying on push or pull status."
}

function describeWorkingTree(
  uncommitted: number,
  peerOnlyChanges = false,
  peerOwnedChanges = false
): string {
  if (uncommitted === 0) return " The working tree is clean."
  if (peerOnlyChanges) {
    return ` ${plural(uncommitted, "uncommitted file")} belonging to other active sessions. Leave their work untouched.`
  }
  if (peerOwnedChanges) {
    return ` ${plural(uncommitted, "uncommitted file")}, including work owned by another active session. A commit is not required to stop. Leave peer files untouched.`
  }
  return [
    ` ${plural(uncommitted, "uncommitted file")}.`,
    "We should commit these uncommitted changes before switching context or stopping.",
  ].join(" ")
}

function hasBranchPolicyConflict(options: GitContextLineOptions): boolean {
  return Boolean(options.trunkMode && options.strictNoDirectMain)
}

function describeSyncState(ahead: number, behind: number, branchPolicyConflict = false): string {
  if (ahead > 0 && behind > 0) {
    return [
      ` Branch has diverged: ${plural(ahead, "local commit")} not pushed`,
      `and ${plural(behind, "remote commit")} not pulled.`,
      branchPolicyConflict
        ? "We should pull or rebase and resolve any content conflicts without choosing a push path until the workflow conflict is resolved."
        : "We should pull or rebase, resolve any conflicts, then push.",
    ].join(" ")
  }
  if (ahead > 0) {
    const guidance = branchPolicyConflict ? "" : ` We should push ${thisThese(ahead, "commit")}.`
    return ` ${plural(ahead, "commit")} not yet pushed.${guidance}`
  }
  if (behind > 0) {
    return ` ${plural(behind, "commit")} behind remote. We should pull or rebase before pushing.`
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

  if (hasBranchPolicyConflict(options)) {
    return BRANCH_POLICY_CONFLICT_MESSAGE
  }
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

function describeTrunkBranchMismatch(branch: string, options: GitContextLineOptions): string {
  if (
    options.trunkMode &&
    branch !== "(detached)" &&
    options.defaultBranch &&
    branch !== options.defaultBranch
  ) {
    return `Current branch is ${branch}; trunk mode expects ${options.defaultBranch}.`
  }
  return ""
}

function describeWorkflowPolicy(branch: string, options: GitContextLineOptions): string {
  const parts = [
    describeBranchWorkflow(options),
    describeCollaborationPolicy(options),
    describeTrunkBranchMismatch(branch, options),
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
  const { branch, total: uncommitted, ahead, behind, upstream, upstreamGone } = gitStatus
  const options = normalizeGitContextLineOptions(collabModeOrOptions)

  if (isDetachedBranch(branch)) {
    const files = uncommitted ? ` ${plural(uncommitted, "uncommitted file")}.` : ""
    return `HEAD is detached.${files} ${DETACHED_HEAD_WARNING}`
  }

  let line = `On branch ${branch}`
  line += describeUpstream(upstream, upstreamGone)
  line += describeWorkingTree(uncommitted, options.peerOnlyChanges, options.peerOwnedChanges)
  line += describeSyncState(ahead, behind, hasBranchPolicyConflict(options))
  line += describeUnpushedCommitSummaries(ahead, unpushedCommitSummaries)

  line += describeWorkflowPolicy(branch, options)

  return line
}

function describeBranchStateUncommitted(
  branch: string,
  uncommitted: number,
  effective: BranchStateSettings,
  branchPolicyConflict: boolean
): string {
  if (uncommitted <= 0) return ""
  if (branchPolicyConflict) {
    return `We should preserve these ${plural(uncommitted, "uncommitted file")} while resolving the workflow conflict.`
  }
  if (effective.trunkMode) {
    return `We should commit these ${plural(uncommitted, "uncommitted file")} directly to ${branch} with /commit; trunk mode is active.`
  }
  if (effective.strictNoDirectMain && (branch === "main" || branch === "master")) {
    return `We should move these ${plural(uncommitted, "uncommitted file")} onto a feature branch and open a PR; strictNoDirectMain is enabled on ${branch}.`
  }
  return `We should commit these ${plural(uncommitted, "uncommitted file")} with /commit before switching branches or stopping.`
}

function describeBranchStateAhead(
  branch: string,
  ahead: number,
  effective: BranchStateSettings,
  branchPolicyConflict: boolean
): string {
  if (ahead <= 0 || branchPolicyConflict) return ""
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
  const { branch, total: uncommitted, ahead, behind } = gitStatus
  if (isDetachedBranch(branch)) return DETACHED_HEAD_WARNING
  const branchPolicyConflict = hasBranchPolicyConflict(effective)
  const parts = [
    branchPolicyConflict ? BRANCH_POLICY_CONFLICT_MESSAGE : "",
    describeBranchStateUncommitted(branch, uncommitted, effective, branchPolicyConflict),
    describeBranchStateAhead(branch, ahead, effective, branchPolicyConflict),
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
    "If any uncommitted changes do not belong to the current agent, use list-agents " +
    "and send-message to contact the other agents and verify who owns those changes. " +
    "If no owner can be found after checking, proceed with the commit. " +
    "If an owner is found, prompt that agent to commit their changes.\n\n"

  if (behind > 0) {
    reason += `Note: branch '${branch}' is also ${behind} commit(s) behind '${upstream}' - after committing you will need to pull before pushing.\n\n`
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

export function selectTaskSubject(hasUncommitted: boolean, ahead: number, behind: number): string {
  if (hasUncommitted && (ahead > 0 || behind > 0)) return "Commit changes and sync with remote"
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
