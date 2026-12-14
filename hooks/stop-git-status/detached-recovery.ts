import { realpath } from "node:fs/promises"
import { git, gitAttempt } from "../../src/git-helpers.ts"
import type { StopHookInput } from "../../src/schemas.ts"
import { stopActionId } from "../../src/stop-actions.ts"
import {
  type DetachedRecovery,
  detachedRecovery,
  rescueTagCommand,
} from "../../src/utils/detached-head-recovery.ts"
import { readWorktreeHead, type WorktreeHead } from "../../src/utils/git-checkout.ts"
import {
  checkCheckout,
  gitAt,
  linkedCommitProblem,
  listWorktrees,
  type Worktree,
} from "../../src/utils/git-worktree-state.ts"
import { blockStopObj } from "../../src/utils/hook-response.ts"
import {
  buildOwnershipHoldReason,
  resolvePeerHeldFiles,
} from "../../src/utils/session-file-ownership.ts"
import type { GitWorkflowCollectResult } from "./types.ts"

interface RecoveryStep {
  next: string
  detail?: string
  integration?: boolean
}

const inspect: RecoveryStep = {
  next: "Check `git status --short --branch` and `swiz worktree list` before moving HEAD.",
}

/** A local merge is not delivery when a remote exists. Never push from detached HEAD. */
async function primaryDelivery(primary: Worktree): Promise<RecoveryStep | null> {
  const problem = await checkCheckout(primary, true)
  const ref = await git(["symbolic-ref", "-q", "HEAD"], primary.path)
  if (problem || ref !== `refs/heads/${primary.branch}`)
    return {
      next: "Check the primary checkout with `swiz worktree list` and preserve any local changes there.",
      detail: problem ?? undefined,
    }
  if (!(await gitAt(primary.path, "remote")).trim()) return null
  const tracking = await gitAt(
    primary.path,
    "for-each-ref",
    "--format=%(upstream)%00%(upstream:remoteref)",
    ref
  )
  const [upstream, destination] = tracking.trim().split("\0")
  if (!upstream?.startsWith("refs/remotes/") || destination !== ref)
    return {
      next: "Check `git branch -vv` in the primary checkout and use /push there to confirm tracking for the default branch.",
    }
  const delivered = await gitAttempt(
    ["--no-replace-objects", "merge-base", "--is-ancestor", primary.head, upstream],
    primary.path
  )
  return delivered.exitCode === 0
    ? null
    : {
        next: "Use /push in the primary checkout to deliver the integrated work on the default branch.",
      }
}

/** Linked work must be both integrated and delivered, whether HEAD is named or detached. */
export async function linkedTrunkStep(
  primary: Worktree,
  source: Worktree
): Promise<RecoveryStep | null> {
  const issue = await linkedCommitProblem(primary, source)
  if (issue) return { next: issue.next, detail: issue.reason, integration: true }
  const pending = await primaryDelivery(primary)
  return (
    pending && {
      ...pending,
      integration: true,
      detail: pending.detail ?? `Primary checkout: ${primary.path}`,
    }
  )
}

async function trunkStep(route: DetachedRecovery, tree: Worktree): Promise<RecoveryStep | null> {
  if (route.kind === "linked") return await linkedTrunkStep(route.primary, route.source)
  const refs = await gitAt(
    tree.path,
    "--no-replace-objects",
    "for-each-ref",
    "--count=1",
    "--format=%(refname)",
    "--contains",
    tree.head,
    "refs/heads",
    "refs/tags"
  )
  if (refs.trim()) return { next: route.next }
  return {
    next: `Preserve this commit locally with \`${rescueTagCommand(tree.head)}\`.`,
    detail: route.next,
  }
}

function operationStep(operation: NonNullable<WorktreeHead["operation"]>): RecoveryStep {
  if (operation === "rebase")
    return {
      next: "Resolve conflicts in the rebase in progress before running git rebase --continue.",
      detail:
        "If the rebase must be abandoned, preserve any needed resolutions before git rebase --abort.",
    }
  if (operation === "bisect")
    return {
      next: "Record the result of the bisect in progress before ending the search with git bisect reset.",
    }
  return {
    next: `Check \`git status\` and finish the ${operation} in progress here before moving HEAD.`,
  }
}

async function recoveryStep(
  input: StopHookInput,
  tree: Worktree,
  trees: Worktree[]
): Promise<RecoveryStep | null> {
  const hold = buildOwnershipHoldReason(await resolvePeerHeldFiles(tree.path, input.session_id))
  if (hold)
    return {
      next: "Leave the checkout untouched until file ownership is confirmed and peer edits are safe.",
      detail: hold,
    }
  const head = await readWorktreeHead(tree.path)
  if (head?.commit !== tree.head) return inspect
  if (head.operation) return operationStep(head.operation)

  const problem = await checkCheckout(tree, true)
  if (problem)
    return {
      next: "Inspect `git status --short --branch`. Finish any operation in place and use /commit only for your own changes before moving HEAD.",
      detail: problem,
    }

  const route = await detachedRecovery(tree.path, tree.head, input, trees)
  if (route.kind === "inspect") return { next: route.next }
  if (route.kind === "primary" || route.kind === "linked") return await trunkStep(route, tree)
  return {
    next: route.next,
    detail: `Preserve this tip with git switch -c <branch> ${tree.head.slice(0, 12)} or, once preserved, switch to a free existing branch with git switch <branch>.`,
  }
}

interface DetachedCheckout {
  path: string
  commit: string
  main: boolean
  tree?: Worktree
}

/** A detached primary checkout takes precedence even when Stop runs in a linked worktree. */
async function locateDetached(cwd: string, trees: Worktree[]): Promise<DetachedCheckout | null> {
  const primary = trees[0]
  if (primary?.detached && primary.head)
    return { path: primary.path, commit: primary.head, main: true, tree: primary }
  const current = await readWorktreeHead(cwd)
  if (!current?.commit) return null
  const path = await realpath(current.workTree)
  const commit = current.commit
  const tree = trees.find((entry) => entry.detached && entry.head === commit && entry.path === path)
  return { path, commit, main: false, tree }
}

function recoveryBlock(
  { path, commit, main }: DetachedCheckout,
  step: RecoveryStep,
  sessionId?: string
): GitWorkflowCollectResult {
  const short = commit.slice(0, 12)
  const label = main ? "main" : "current"
  const reason = `The ${label} Git worktree is on a detached HEAD at ${short}.`
  const doneWhen = step.integration
    ? "The clean linked worktree's commits are integrated and delivered on the primary default branch."
    : "The worktree is attached to a branch."
  return {
    kind: "block",
    summary: `${reason}\n\n${main ? "Main worktree" : "Worktree"}: ${path}`,
    steps: [
      step.next,
      ...(step.detail ? [step.detail] : []),
      "Verify the result with git status --short --branch.",
    ],
    action: {
      id: stopActionId(path, "detached", `${short} ${step.next}`),
      kind: "recovery",
      title: "Inspect the detached worktree",
      reason: `${reason} ${path}`,
      instruction: step.next,
      doneWhen,
    },
    willNeedPush: false,
    sessionId,
    cwd: path,
    taskSubject: step.integration
      ? "Verify worktree integration"
      : main
        ? "Reattach main worktree HEAD"
        : "Reattach worktree HEAD",
    taskDesc: `note: ${label} worktree ${path} detached at ${commit}. ${step.next}`,
  }
}

export async function collectDetachedWorktreeStop(
  input: StopHookInput
): Promise<GitWorkflowCollectResult | null> {
  const cwd = input.cwd
  if (!cwd?.trim()) {
    const reason = buildOwnershipHoldReason({ known: false, reason: "missing-cwd" })
    return { kind: "hookOutput", output: { ...blockStopObj(reason), reason } }
  }
  const trees = await listWorktrees(cwd).catch(() => [])
  const checkout = await locateDetached(cwd, trees)
  if (!checkout) return null
  const step = checkout.tree
    ? await recoveryStep(input, checkout.tree, trees).catch(() => inspect)
    : inspect
  // Only a clean registered linked checkout verified against the primary trunk can finish detached.
  return step ? recoveryBlock(checkout, step, input.session_id) : null
}
