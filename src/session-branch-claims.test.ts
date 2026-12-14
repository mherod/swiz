import { expect, test } from "bun:test"
import { IssueStore } from "./issue-store.ts"
import { BRANCH_LEASE_MS } from "./session-branch-claims.ts"

const commit = {
  checkout: "/project",
  sessionCwd: "/project/src",
  sessionId: "owner",
  branch: "feature",
  parent: "base",
  head: "first",
}

test("only contiguous verified commits by one owner renew the original chain", () => {
  const store = new IssueStore(":memory:")
  try {
    const claims = store.branchClaims
    const now = Date.now()
    claims.recordCommit(commit, now)
    const first = claims.active(commit.checkout, now)
    expect(first?.expiresAt).toBe(now + BRANCH_LEASE_MS)
    expect(claims.active(commit.checkout, now - 1)).toBeNull()
    claims.recordCommit({ ...commit, sessionId: "observer" }, now + 1)
    expect(claims.active(commit.checkout, now + 1)).toEqual(first)
    const second = { ...commit, head: "second", parent: "first" }
    claims.recordCommit(second, now + 2)
    expect(claims.active(commit.checkout, now + BRANCH_LEASE_MS)).toMatchObject({
      base: "base",
      head: "second",
      sessionId: "owner",
    })
    expect(claims.active(commit.checkout, now + BRANCH_LEASE_MS + 2)).toBeNull()
    claims.recordCommit({ ...commit, head: "third", parent: "second" }, now + BRANCH_LEASE_MS + 3)
    expect(claims.active(commit.checkout, now + BRANCH_LEASE_MS + 3)?.base).toBe("second")
  } finally {
    store.close()
  }
})

test("handoff and maintenance remove only the matching leases", () => {
  const store = new IssueStore(":memory:")
  try {
    const claims = store.branchClaims
    const now = Date.now()
    claims.recordCommit(commit, now)
    claims.recordCommit({ ...commit, checkout: "/linked" }, now)
    claims.recordCommit({ ...commit, checkout: "/other", sessionId: "peer" }, now + 5)
    expect(claims.release("peer", commit.checkout)).toBe(0)
    expect(claims.release("owner", "/linked")).toBe(1)
    expect(claims.active(commit.checkout, now)?.sessionId).toBe("owner")
    store.maintain(now + BRANCH_LEASE_MS)
    expect(claims.release("owner")).toBe(0)
    expect(claims.release("peer")).toBe(1)
  } finally {
    store.close()
  }
})
