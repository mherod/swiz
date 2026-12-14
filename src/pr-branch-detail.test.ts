import { describe, expect, test } from "bun:test"

import {
  mapGhPrBranchDetail,
  mapSyncedPrBranchDetail,
  outstandingChangeRequests,
} from "./pr-branch-detail.ts"

describe("PR branch detail mappers", () => {
  test("normalizes daemon and sync sources to the same contract", () => {
    const longBody = "x".repeat(510)
    const fromDaemon = mapGhPrBranchDetail({
      reviewDecision: "CHANGES_REQUESTED",
      requestedReviewers: [{ login: "reviewer" }, {}],
      comments: [{ id: 1 }, { id: 2 }],
      reviews: [
        {
          state: "CHANGES_REQUESTED",
          author: { login: "author" },
          body: longBody,
        },
      ],
      mergeable: "MERGEABLE",
    })
    const fromSync = mapSyncedPrBranchDetail(
      {
        reviewDecision: "CHANGES_REQUESTED",
        requestedReviewers: [{ login: "reviewer" }, {}],
        mergeable: "MERGEABLE",
      },
      [{ id: 1 }, { id: 2 }],
      [
        {
          state: "CHANGES_REQUESTED",
          user: { login: "author" },
          body: longBody,
        },
      ]
    )

    expect(fromDaemon).toEqual(fromSync)
    expect(fromDaemon.changesRequestedReviews[0]?.body).toHaveLength(500)
  })

  test("supplies stable defaults for missing source fields", () => {
    expect(mapGhPrBranchDetail({})).toEqual({
      reviewDecision: "",
      requestedReviewers: [],
      commentCount: 0,
      changesRequestedReviews: [],
      mergeable: "UNKNOWN",
    })
    expect(mapSyncedPrBranchDetail({}, null, null)).toEqual(mapGhPrBranchDetail({}))
  })
})

describe("outstanding review requests", () => {
  const request = {
    state: "CHANGES_REQUESTED",
    user: { login: "reviewer" },
    submitted_at: "2026-01-01T00:00:00Z",
  }
  const approval = {
    state: "APPROVED",
    user: { login: "Reviewer" },
    submitted_at: "2026-01-02T00:00:00Z",
  }

  test("uses dates rather than list order and keeps other reviewers' requests", () => {
    const peer = { ...request, user: { login: "peer" } }
    const newer = { ...request, submitted_at: "2026-01-03T00:00:00Z" }
    const reviews = [approval, peer, request, newer]
    expect(outstandingChangeRequests(reviews)).toEqual([peer, newer])
    const gh = mapGhPrBranchDetail({
      reviews: reviews.map((r) => ({
        state: r.state,
        author: r.user,
        submittedAt: r.submitted_at,
      })),
    })
    expect(gh).toEqual(mapSyncedPrBranchDetail({}, [], reviews))
    expect(gh.changesRequestedReviews.map((r) => r.login)).toEqual(["peer", "reviewer"])
  })

  test("neither comments nor uncertain timing nor someone else's approval clear a request", () => {
    for (const later of [
      { ...approval, state: "COMMENTED" },
      { ...approval, state: "DISMISSED" },
      { ...approval, user: { login: "peer" } },
      { ...approval, submitted_at: request.submitted_at },
      { ...approval, submitted_at: undefined },
      { ...approval, submitted_at: "invalid" },
    ]) {
      expect(outstandingChangeRequests([request, later])).toEqual([request])
    }
    expect(
      outstandingChangeRequests([{ ...request, submitted_at: undefined }, approval])
    ).toHaveLength(1)
  })
})
