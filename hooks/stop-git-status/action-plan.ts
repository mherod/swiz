/**
 * Action plan generation for git workflow.
 *
 * Builds commit, pull, and push steps based on collaboration mode,
 * branch state, and policy requirements.
 */

import { getCollaborationModePolicy } from "../../src/collaboration-policy.ts"
import type { CollaborationMode } from "../../src/settings.ts"
import { skillExistsForHookPayload } from "../../src/skill-utils.ts"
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
 * Check if collaboration mode allows direct push to main/master.
 */
function allowsDirectMainCollaborationWorkflow(mode: CollaborationMode): boolean {
  return mode === "solo" || mode === "auto"
}

/**
 * Build push sub-steps for a given collaboration policy.
 */
function remotePushSubSteps(
  policy: Awaited<ReturnType<typeof getCollaborationModePolicy>>,
  branch: string,
  onDefaultBranch: boolean,
  trunkMode: boolean,
  defaultBranch: string
): ActionPlanItem[] {
  const steps: ActionPlanItem[] = [`git push origin ${branch}`]
  if (!trunkMode && !onDefaultBranch && policy.requirePullRequest) {
    steps.push(`Open or update a PR: gh pr create --base ${defaultBranch} (if no PR exists)`)
  }
  if (!trunkMode && !onDefaultBranch && policy.requirePeerReview) {
    steps.push("Request a peer review before merging")
  }
  return steps
}

/**
 * Build push sub-steps based on collaboration mode and policy.
 */
function pushSubStepsForPolicy(
  policy: Awaited<ReturnType<typeof getCollaborationModePolicy>>,
  branch: string,
  collabMode: CollaborationMode,
  trunkMode: boolean,
  defaultBranch: string
): ActionPlanItem[] {
  const onDefault = isDefaultBranch(branch, defaultBranch)

  if (trunkMode && onDefault) {
    return [`git push origin ${branch}`]
  }

  if (allowsDirectMainCollaborationWorkflow(collabMode)) {
    return remotePushSubSteps(policy, branch, onDefault, trunkMode, defaultBranch)
  }

  // On default branch when direct push is not permitted
  if (policy.requireFeatureBranch && onDefault && !trunkMode) {
    const steps: ActionPlanItem[] = [
      "Direct push to the default branch is not permitted — create a feature branch",
      `git checkout -b <type>/<slug>`,
      `git push origin <feature-branch>`,
    ]
    if (policy.requirePullRequest) {
      steps.push(`Open a PR: gh pr create --base ${defaultBranch}`)
    }
    if (policy.requirePeerReview) {
      steps.push("Request a peer review before merging")
    }
    return steps
  }

  return remotePushSubSteps(policy, branch, onDefault, trunkMode, defaultBranch)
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
  if (skillExistsForHookPayload("commit", payload ?? {})) {
    subSteps.push("/commit — Stage and commit with Conventional Commits")
  }

  if (ownership && ownership.editedByOthers.length > 0) {
    subSteps.push(
      ownership.editedByUs.length > 0
        ? // `--` ends option parsing: a filename starting with "-" must not
          // become a git option (quoting alone cannot prevent that).
          `git add -- ${formatPathArgs(ownership.editedByUs)}`
        : "No dirty files are recorded to this session — do not stage anything yet.",
      `Leave the peer session's files uncommitted: ${formatPathList(ownership.editedByOthers)}`
    )
    if (ownership.editedByUs.length > 0) {
      subSteps.push('git commit -m "<type>(<scope>): <summary>"')
    }
    if (ownership.unattributed.length > 0) {
      subSteps.push(
        "Unattributed files (not evidence of a peer — may be yours): establish ownership " +
          `before staging: ${formatPathList(ownership.unattributed)}`
      )
    }
    subSteps.push(
      "Types: feat, fix, refactor, docs, style, test, chore. Keep summary under 50 characters."
    )
    return ["Commit YOUR changes only — another live session has edits in this checkout:", subSteps]
  }

  subSteps.push(
    "git add .",
    'git commit -m "<type>(<scope>): <summary>"',
    "Types: feat, fix, refactor, docs, style, test, chore. Keep summary under 50 characters."
  )
  return ["Commit your changes:", subSteps]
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
  subSteps.push("git pull --rebase --autostash")
  return ["Pull and rebase:", subSteps]
}

interface PushStepParams {
  branch: string
  upstream: string
  ahead: number
  collabMode: CollaborationMode
  trunkMode: boolean
  defaultBranch: string
  hookPayload?: Record<string, unknown>
}

/**
 * Build push action plan step.
 */
function buildPushSteps(p: PushStepParams): [string, ActionPlanItem[]] {
  const { branch, upstream, ahead, collabMode, trunkMode, defaultBranch, hookPayload } = p
  const policy = getCollaborationModePolicy(collabMode)
  const onDefault = isDefaultBranch(branch, defaultBranch)
  const mainBlocked =
    !trunkMode &&
    policy.requireFeatureBranch &&
    onDefault &&
    !allowsDirectMainCollaborationWorkflow(collabMode)

  const pushHeader = mainBlocked
    ? `Move commits off '${branch}' to a feature branch:`
    : ahead > 0
      ? `Push ${ahead} commit(s) to '${upstream}':`
      : `Push your committed changes to '${upstream}':`
  const subSteps: ActionPlanItem[] = []
  if (skillExistsForHookPayload("push", hookPayload ?? {})) {
    subSteps.push("/push — Push to remote with collaboration guard")
  }
  subSteps.push(...pushSubStepsForPolicy(policy, branch, collabMode, trunkMode, defaultBranch))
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

/** Build the complete workflow for the current Git state. */
export function buildGitWorkflowSections(opts: {
  summary: string
  hasUncommitted: boolean
  hasRemote: boolean
  behind: number
  ahead: number
  branch: string
  upstream: string
  collabMode: CollaborationMode
  trunkMode: boolean
  defaultBranch: string
  hookPayload?: Record<string, unknown>
  ownership: SessionFileOwnershipResult
}): ActionPlanItem[] {
  const {
    summary: _,
    hasUncommitted,
    hasRemote,
    behind,
    ahead,
    branch,
    upstream,
    collabMode,
    trunkMode,
    defaultBranch,
    hookPayload,
    ownership: resolution,
  } = opts

  if (!resolution.known) return [buildOwnershipHoldReason(resolution)]
  const ownership = resolution.ownership
  if (branch === "(detached)") return buildDetachedSteps(ownership)
  const steps: ActionPlanItem[] = []

  if (hasUncommitted) {
    const [header, subSteps] = buildCommitSteps(hookPayload, ownership)
    steps.push(header, ...subSteps)
  }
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
    const [header, subSteps] = buildPushSteps({
      branch,
      upstream,
      ahead,
      collabMode,
      trunkMode,
      defaultBranch,
      hookPayload,
    })
    steps.push(header, ...subSteps)
  }

  return steps
}
