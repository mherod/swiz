/** Canonical PR review and comment summary stored per branch head. */
export interface PrBranchDetail {
  reviewDecision: string
  requestedReviewers: string[]
  commentCount: number
  changesRequestedReviews: Array<{ login: string; body: string }>
  mergeable: string
}

export interface GhPrBranchDetailSource {
  reviewDecision?: string
  requestedReviewers?: Array<{ login?: string }>
  comments?: object[]
  reviews?: Array<{
    state?: string
    author?: { login?: string }
    submittedAt?: string
    body?: string
  }>
  mergeable?: string
}

export interface SyncedPrBranchDetailSource {
  reviewDecision?: string
  requestedReviewers?: Array<{ login?: string }>
  mergeable?: string
}

export interface SyncedPrBranchReviewSource {
  state?: string
  user?: { login?: string }
  submitted_at?: string
  body?: string
}

function requestedReviewerLogins(reviewers: Array<{ login?: string }> | undefined): string[] {
  return (reviewers ?? [])
    .map((reviewer) => reviewer.login)
    .filter((login): login is string => typeof login === "string" && login.length > 0)
}

/** Only a strictly later approval by the same reviewer supersedes a change request.
 * Both GitHub response shapes are accepted. Keep requests when ordering is unknown. */
export function outstandingChangeRequests<T extends SyncedPrBranchReviewSource>(reviews: T[]): T[] {
  const approvals = new Map<string, number>()
  for (const review of reviews) {
    if (review.state !== "APPROVED") continue
    const reviewer = review.user?.login?.toLowerCase()
    const time = Date.parse(review.submitted_at ?? "")
    if (reviewer && Number.isFinite(time)) {
      approvals.set(reviewer, Math.max(time, approvals.get(reviewer) ?? -Infinity))
    }
  }
  return reviews.filter((review) => {
    if (review.state !== "CHANGES_REQUESTED") return false
    const approved = approvals.get(review.user?.login?.toLowerCase() ?? "")
    const requested = Date.parse(review.submitted_at ?? "")
    return approved === undefined || !Number.isFinite(requested) || requested >= approved
  })
}

function changesRequestedReviews(
  reviews: SyncedPrBranchReviewSource[]
): PrBranchDetail["changesRequestedReviews"] {
  return outstandingChangeRequests(reviews)
    .map((review) => ({ login: review.user?.login ?? "", body: review.body?.slice(0, 500) ?? "" }))
    .filter((review) => review.login.length > 0)
}

/** Map the `gh pr view` response used by the daemon-backed reader. */
export function mapGhPrBranchDetail(source: GhPrBranchDetailSource): PrBranchDetail {
  return {
    reviewDecision: source.reviewDecision ?? "",
    requestedReviewers: requestedReviewerLogins(source.requestedReviewers),
    commentCount: Array.isArray(source.comments) ? source.comments.length : 0,
    changesRequestedReviews: changesRequestedReviews(
      (source.reviews ?? []).map((review) => ({
        state: review.state,
        user: review.author,
        submitted_at: review.submittedAt,
        body: review.body,
      }))
    ),
    mergeable: source.mergeable ?? "UNKNOWN",
  }
}

/** Map the PR, comments, and reviews fetched by the SQLite sync path. */
export function mapSyncedPrBranchDetail(
  source: SyncedPrBranchDetailSource,
  comments: object[] | null,
  reviews: SyncedPrBranchReviewSource[] | null
): PrBranchDetail {
  return {
    reviewDecision: source.reviewDecision ?? "",
    requestedReviewers: requestedReviewerLogins(source.requestedReviewers),
    commentCount: comments?.length ?? 0,
    changesRequestedReviews: changesRequestedReviews(reviews ?? []),
    mergeable: source.mergeable ?? "UNKNOWN",
  }
}
