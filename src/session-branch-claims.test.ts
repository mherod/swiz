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

test("activity only extends the exact active lease and keeps the whole commit chain", () => {
  const store = new IssueStore(":memory:")
  try {
    const claims = store.branchClaims
    const now = Date.now()
    claims.recordCommit(commit, now)
    claims.recordCommit({ ...commit, parent: "first", head: "second" }, now + 1)
    const current = claims.active(commit.checkout, now + 1)!
    expect(claims.hasActiveLease("owner", now + 1)).toBe(true)
    expect(claims.hasActiveLease("peer", now + 1)).toBe(false)
    for (const mismatch of [
      { sessionId: "peer" },
      { checkout: "/linked" },
      { branch: "other" },
      { head: "other" },
    ]) {
      expect(claims.renew({ ...current, ...mismatch }, now + 2)).toBe(false)
    }
    expect(claims.renew(current, now)).toBe(false)
    expect(claims.renew(current, current.expiresAt - 1)).toBe(true)
    const renewed = claims.active(commit.checkout, current.expiresAt)!
    expect(renewed).toEqual({
      ...current,
      base: "base",
      expiresAt: current.expiresAt - 1 + BRANCH_LEASE_MS,
    })
    expect(claims.renew(renewed, renewed.expiresAt)).toBe(false)
    expect(claims.hasActiveLease("owner", renewed.expiresAt)).toBe(false)
  } finally {
    store.close()
  }
})

test("a delayed heartbeat cannot overwrite a release, another renewal or a newer commit", () => {
  const store = new IssueStore(":memory:")
  try {
    const claims = store.branchClaims
    const now = Date.now()
    claims.recordCommit(commit, now)
    const original = claims.active(commit.checkout, now)!
    expect(claims.renew(original, now + 1)).toBe(true)
    expect(claims.renew(original, now + 2)).toBe(false)
    const updated = claims.active(commit.checkout, now + 2)!
    claims.release(commit.sessionId)
    expect(claims.renew(updated, now + 3)).toBe(false)
    expect(claims.active(commit.checkout, now + 3)).toBeNull()
    claims.recordCommit({ ...commit, sessionId: "peer", head: "other" }, now + 4)
    expect(claims.renew(updated, now + 5)).toBe(false)
    expect(claims.active(commit.checkout, now + 5)?.sessionId).toBe("peer")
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
