import { type ActionPlanItem, formatActionPlan } from "../../src/action-plan.ts"
import { skillAdvice, skillExistsForHookPayload } from "../../src/skill-utils.ts"
import { selectRebaseSuggestionPRs } from "./pull-requests.ts"
import type { StopContext } from "./types.ts"

/** Count of PRs with pending review feedback (changes requested + review required). */
export function feedbackPrCount(
  ctx: Pick<StopContext, "changesRequestedPRs" | "reviewRequiredPRs">
): number {
  return ctx.changesRequestedPRs.length + ctx.reviewRequiredPRs.length
}

function buildConflictSteps(ctx: StopContext): ActionPlanItem[] {
  const { shown: shownConflictingPRs, hiddenCount: hiddenConflictingPRs } =
    selectRebaseSuggestionPRs(ctx.conflictingPRs)
  const prListParts = shownConflictingPRs.map((pr) => `#${pr.number} ${pr.title}`)
  if (hiddenConflictingPRs > 0) {
    prListParts.push(`…and ${hiddenConflictingPRs} more`)
  }
  const rebaseAdvice = skillAdvice(
    "rebase-onto-main",
    "Use /rebase-onto-main only for a verified main base and an authorized rebase.",
    "Check the PR head and base, then inspect git status --short --branch. Preserve local work before updating the PR branch from its actual base. Use /push after verification."
  )
  const resolveAdvice = skillAdvice(
    "resolve-conflicts",
    "/resolve-conflicts — Resolve any rebase conflicts",
    "Inspect git status, resolve the conflicting files and stage only those paths. Continue the operation reported by Git."
  )
  return [
    `We should resolve merge conflicts on ${ctx.conflictingPRs.length} open PR(s): ${prListParts.join("; ")}`,
    [rebaseAdvice, resolveAdvice],
  ]
}

function buildPrFeedbackSteps(
  ctx: StopContext,
  payload?: Record<string, unknown>
): ActionPlanItem[] {
  const feedbackPRs = [...ctx.changesRequestedPRs, ...ctx.reviewRequiredPRs]
  const allChangesRequested = feedbackPRs.every((p) => p.reviewDecision === "CHANGES_REQUESTED")
  const label = allChangesRequested
    ? "changes requested"
    : "pending feedback (CHANGES_REQUESTED or REVIEW_REQUIRED)"
  const prListLines = feedbackPRs.map((pr) => {
    const decisionTag =
      pr.reviewDecision === "CHANGES_REQUESTED" ? "[changes requested]" : "[review required]"
    return `#${pr.number} ${pr.title} ${decisionTag}`
  })
  const firstPrNum =
    ctx.changesRequestedPRs[0]?.number ?? ctx.reviewRequiredPRs[0]?.number ?? "<number>"
  const subSteps: ActionPlanItem[] = []
  if (skillExistsForHookPayload("work-on-prs", payload ?? {}))
    subSteps.push("/work-on-prs — Start working on the next PR")
  subSteps.push(
    `Read ALL feedback for PR #${firstPrNum}: top-level comments, inline review comments, and review summaries`,
    "Address unresolved feedback on the PR head. Use /commit for the verified changes.",
    "Run quality checks: bun run typecheck && bun run lint && bun test",
    `Use /push for the PR branch, then verify CI with gh pr checks ${firstPrNum}.`,
    `Use /pr-comments-address for outstanding requests. Seek re-review when authorized and keep the branch in place until requests clear.`
  )
  return [
    `We should address this PR review feedback on ${feedbackPRs.length} open PR(s) with ${label}: ${prListLines.join("; ")}`,
    subSteps,
  ]
}

const planStepBuilders: Record<
  "feedback" | "conflict",
  (ctx: StopContext, payload?: Record<string, unknown>) => ActionPlanItem[] | null
> = {
  feedback: (ctx, payload) =>
    feedbackPrCount(ctx) > 0 ? buildPrFeedbackSteps(ctx, payload) : null,
  conflict: (ctx) => (ctx.conflictingPRs.length > 0 ? buildConflictSteps(ctx) : null),
}

export function buildStopPlanSteps(
  ctx: StopContext,
  payload?: Record<string, unknown>
): ActionPlanItem[] {
  const planSteps: ActionPlanItem[] = []

  // Order: feedback first, then conflicts
  for (const key of ["feedback", "conflict"] as const) {
    const steps = planStepBuilders[key](ctx, payload)
    if (steps) planSteps.push(...steps)
  }

  return planSteps
}

export function formatStopReason(planSteps: ActionPlanItem[]): string {
  const headerParts = [
    "We should address the open pull request feedback or merge conflicts before finishing the session.",
  ]

  return formatActionPlan(planSteps, {
    translateToolNames: true,
    header: headerParts.join("\n"),
  })
}
