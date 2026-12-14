/**
 * Action plan generation for git workflow.
 *
 * Builds commit, pull, and push steps based on collaboration mode,
 * branch state, and policy requirements.
 */

import { getCollaborationModePolicy } from "../../src/collaboration-policy.ts"
import type { CollaborationMode } from "../../src/settings.ts"
import { skillExistsForHookPayload } from "../../src/skill-utils.ts"
import { branchRecoveryAdvice, CHECK_UPSTREAM } from "../../src/utils/git-context-messages.ts"
import { isDefaultBranch } from "../../src/utils/git-utils.ts"
import {
  buildOwnershipHoldReason,
  type SessionFileOwnership,
  type SessionFileOwnershipResult,
} from "../../src/utils/session-file-ownership.ts"
import { quotePosixShellArg } from "../../src/utils/shell-patterns.ts"
import type { ActionPlanItem } from "./types.ts"

/** Bounded, comma-joined path list for plan text. */
function formatPathList(paths: readonly string[], max = 20): string {
  const shown = paths.slice(0, max).join(", ")
  return paths.length > max ? `${shown} (and ${paths.length - max} more)` : shown
}

/**
 * Bounded, space-joined path list that stays copy-runnable as command
 * arguments — comma-joined prose glued pathspecs together ("mine.ts,").
 * Every non-trivial path is single-quote escaped: file names come from
 * `git status` (repo-controlled), and double quotes would still let `$`
 * and backticks substitute — a filename-to-command-injection channel.
 */
function formatPathArgs(paths: readonly string[], max = 20): string {
  const shown = paths.slice(0, max).map(quotePosixShellArg).join(" ")
  return paths.length > max
    ? `${shown} # and ${paths.length - max} more — list with git status`
    : shown
}

/**
 * Build commit action plan step.
 *
 * When another live session's edits sit in the tree, a whole-tree `git add .`
 * would sweep their in-flight work into this session's commit under this
 * session's authorship (issue #841) — the plan then stages only paths this
 * session's edit ledger owns, and names what it deliberately leaves.
 */
export function buildCommitSteps(
  payload?: Record<string, unknown>,
  ownership?: SessionFileOwnership | null
): [string, ActionPlanItem[]] {
  const subSteps: ActionPlanItem[] = []
  const {
    editedByOthers: peers,
    editedByUs: own,
    unattributed,
  } = ownership ?? { editedByOthers: [], editedByUs: [], unattributed: [] }
  if (peers.length)
    subSteps.push(`Leave the peer session's files uncommitted: ${formatPathList(peers)}`)
  if (unattributed.length) {
    subSteps.push(
      `Review these files and establish ownership before staging: ${formatPathList(unattributed)}`
    )
  }
  if (!own.length) {
    subSteps.push(
      "No dirty files are recorded to this session — do not stage anything yet. Review git status and git diff to confirm your paths."
    )
    if (unattributed.length)
      subSteps.push("Once ownership is confirmed, use /commit only for your verified paths.")
    return ["Confirm file ownership before committing:", subSteps]
  }
  if (skillExistsForHookPayload("commit", payload ?? {})) {
    subSteps.push("/commit — Stage and commit with Conventional Commits")
  }
  // Limit both staging and the commit to confirmed paths, including when the index has other work.
  const paths = formatPathArgs(own)
  subSteps.push(
    `git add -- ${paths}`,
    `git commit --only -m "<type>(<scope>): <summary>" -- ${paths}`,
    "Types: feat, fix, refactor, docs, style, test, chore. Keep summary under 50 characters."
  )
  return [
    peers.length
      ? "Commit YOUR changes only — another live session has edits in this checkout:"
      : "Commit your changes:",
    subSteps,
  ]
}

/**
 * Build pull action plan step.
 */
function buildPullSteps(
  payload?: Record<string, unknown>,
  ownership?: SessionFileOwnership | null
): [string, ActionPlanItem[]] {
  const subSteps: ActionPlanItem[] = []
  if (skillExistsForHookPayload("resolve-conflicts", payload ?? {})) {
    subSteps.push("/resolve-conflicts — Use if conflicts arise during rebase")
  }
  if (ownership && ownership.editedByOthers.length > 0) {
    // --autostash would stash and reapply the peer's uncommitted files; a
    // conflicted reapply strands their work in a stash they never created.
    subSteps.push(
      "A peer session has uncommitted files here — prefer waiting for them to commit " +
        "before rebasing; --autostash would sweep their work through a stash."
    )
    return ["Hold the rebase until peer files are committed:", subSteps]
  }
  subSteps.push(
    "Check git status --short --branch. Once clean, verify the upstream and run git pull --rebase --no-autostash."
  )
  return ["Pull and rebase:", subSteps]
}

interface PushStepParams {
  branch: string
  upstream: string
  ahead: number
  collabMode: CollaborationMode
  trunkMode: boolean
  strictNoDirectMain?: boolean
  pushCooldownMinutes?: number
  defaultBranch: string
  hookPayload?: Record<string, unknown>
}

function pushCommand({ branch, upstream, pushCooldownMinutes }: PushStepParams): string {
  if (upstream !== `origin/${branch}`) {
    return "Check git branch -vv and git remote -v. Use /push to verify the destination and refspec for this upstream."
  }
  const push = pushCooldownMinutes ? "swiz push-wait" : "git push"
  return `${push} origin ${quotePosixShellArg(branch)}`
}

function buildPushSteps(p: PushStepParams): [string, ActionPlanItem[]] {
  const { branch, upstream, ahead, collabMode, trunkMode, defaultBranch, hookPayload } = p
  const policy = getCollaborationModePolicy(collabMode)
  const onDefault = isDefaultBranch(branch, defaultBranch)
  const pushHeader =
    ahead > 0
      ? `Push ${ahead} commit(s) to '${upstream}':`
      : `Push your committed changes to '${upstream}':`
  const subSteps: ActionPlanItem[] = []
  if (skillExistsForHookPayload("push", hookPayload ?? {})) {
    subSteps.push("/push — Verify the permitted branch and remote first")
  }
  subSteps.push(pushCommand(p))
  if (!trunkMode && !onDefault && (policy.requirePullRequest || p.strictNoDirectMain)) {
    subSteps.push("Update the existing PR or use /pr-open after checking the integration base.")
    if (policy.requirePeerReview) subSteps.push("Request a peer review before merging")
  }
  return [pushHeader, subSteps]
}

/** A detached checkout has no upstream and may be in the middle of a Git operation. */
export function buildDetachedSteps(ownership: SessionFileOwnership): ActionPlanItem[] {
  if (ownership.editedByOthers.length)
    return [buildOwnershipHoldReason({ known: true, files: ownership.editedByOthers })]
  return [
    "Inspect detached HEAD with git status --short --branch and git branch -a --contains HEAD.",
    "Finish any Git operation in place. Use /commit only for your own edits and preserve the resulting commit before moving HEAD.",
  ]
}

interface WorkflowOptions extends PushStepParams {
  summary: string
  hasUncommitted: boolean
  hasRemote: boolean
  behind: number
  unresolvedUpstream?: boolean
  ownership: SessionFileOwnershipResult
}

/** Build the complete workflow for the current Git state. */
export function buildGitWorkflowSections(opts: WorkflowOptions): ActionPlanItem[] {
  const { hasUncommitted, ahead, branch, collabMode, hookPayload, ownership: resolution } = opts
  if (!resolution.known) return [buildOwnershipHoldReason(resolution)]
  const ownership = resolution.ownership
  if (branch === "(detached)") return buildDetachedSteps(ownership)
  const recovery = branchRecoveryAdvice(
    branch,
    { ...opts, collaborationMode: collabMode },
    hasUncommitted || ahead > 0
  )
  if (recovery)
    return [buildOwnershipHoldReason({ known: true, files: ownership.editedByOthers }) || recovery]
  const steps: ActionPlanItem[] = []

  if (hasUncommitted) {
    const [header, subSteps] = buildCommitSteps(hookPayload, ownership)
    steps.push(header, ...subSteps)
  }
  return [...steps, ...buildRemoteSteps(opts, ownership)]
}

function buildRemoteSteps(
  opts: WorkflowOptions,
  ownership: SessionFileOwnership
): ActionPlanItem[] {
  const { hasUncommitted, hasRemote, behind, ahead, hookPayload } = opts
  const steps: ActionPlanItem[] = []
  if (opts.unresolvedUpstream) return [CHECK_UPSTREAM]
  if (behind > 0) {
    const [header, subSteps] = buildPullSteps(hookPayload, ownership)
    steps.push(header, ...subSteps)
  }
  if (ahead > 0 || (hasUncommitted && hasRemote)) {
    if (ownership.editedByOthers.length > 0) {
      steps.push(
        "Inspect the remaining peer files and retry ownership discovery before continuing the push workflow."
      )
      return steps
    }
    const [header, subSteps] = buildPushSteps(opts)
    steps.push(header, ...subSteps)
  }

  return steps
}
