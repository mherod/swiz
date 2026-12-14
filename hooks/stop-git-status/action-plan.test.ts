import { describe, expect, test } from "bun:test"
import type {
  SessionFileOwnership,
  UnknownOwnership,
} from "../../src/utils/session-file-ownership.ts"
import { buildGitWorkflowSections } from "./action-plan.ts"

function planFor(opts: {
  ownership?: SessionFileOwnership | null
  behind?: number
  policy?: Partial<Parameters<typeof buildGitWorkflowSections>[0]>
  unknown?: UnknownOwnership
}): string {
  const steps = buildGitWorkflowSections({
    summary: "s",
    hasUncommitted: true,
    hasRemote: true,
    behind: opts.behind ?? 0,
    ahead: 0,
    branch: "main",
    upstream: "origin/main",
    collabMode: "solo",
    trunkMode: true,
    defaultBranch: "main",
    ...opts.policy,
    ownership:
      opts.unknown ??
      (opts.ownership
        ? { known: true, ownership: opts.ownership }
        : { known: false, reason: "query-failed" }),
  })
  return JSON.stringify(steps)
}

const PEER_OWNERSHIP: SessionFileOwnership = {
  editedByUs: ["mine.ts", "also-mine.ts"],
  editedByOthers: ["theirs.ts"],
  unattributed: ["unknown.ts"],
}

describe("buildGitWorkflowSections ownership gating (issue #841)", () => {
  test("without ownership data the plan holds instead of assuming solo", () => {
    const plan = planFor({ ownership: null })
    expect(plan).toContain("Inspect the intended checkout")
    expect(plan).not.toContain("git add")
    expect(plan).not.toContain("git commit")
  })

  test("unknown files still need confirmation without a known peer", () => {
    const plan = planFor({
      ownership: { editedByUs: ["mine.ts"], editedByOthers: [], unattributed: ["unknown.ts"] },
    })
    expect(plan).not.toContain("git add .")
    expect(plan).toContain("git add -- mine.ts")
    expect(plan).toContain("establish ownership")
  })

  test("peer edits present: stages only session-owned paths, never the whole tree", () => {
    const plan = planFor({ ownership: PEER_OWNERSHIP })
    expect(plan).not.toContain("git add .")
    // Space-joined so the advice is copy-runnable — comma-joined prose would
    // glue pathspecs together ("mine.ts,") — and `--` ends option parsing so
    // a leading-dash filename can never become a git option.
    expect(plan).toContain("git add -- mine.ts also-mine.ts")
    expect(plan).toContain("Leave the peer session's files uncommitted: theirs.ts")
    expect(plan).toContain("another live session has edits in this checkout")
  })

  test("paths with whitespace are single-quoted in the staged-command advice", () => {
    const plan = planFor({
      ownership: {
        editedByUs: ["my file.ts", "plain.ts"],
        editedByOthers: ["theirs.ts"],
        unattributed: [],
      },
    })
    expect(plan).toContain("git add -- 'my file.ts' plain.ts")
  })

  test("metacharacter paths are single-quoted even without whitespace", () => {
    const plan = planFor({
      ownership: {
        editedByUs: ["a$(cmd).ts", "b`tick`.ts", "c;rm.ts"],
        editedByOthers: ["theirs.ts"],
        unattributed: [],
      },
    })
    // Single quotes neutralize $, backticks, and ; — double quotes would not.
    expect(plan).toContain("git add -- 'a$(cmd).ts' 'b`tick`.ts' 'c;rm.ts'")
  })

  test("option-like paths are quoted and fenced behind --", () => {
    const plan = planFor({
      ownership: {
        editedByUs: ["-rf.ts", "=cmd.ts"],
        editedByOthers: ["theirs.ts"],
        unattributed: [],
      },
    })
    expect(plan).toContain("git add -- '-rf.ts' '=cmd.ts'")
  })

  test("embedded single quotes use the POSIX escape splice", () => {
    const plan = planFor({
      ownership: {
        editedByUs: ["it's.ts"],
        editedByOthers: ["theirs.ts"],
        unattributed: [],
      },
    })
    expect(plan).toContain("git add -- 'it'\\\\''s.ts'")
  })

  test("peer edits present: unattributed files get ownership guidance, not staging", () => {
    const plan = planFor({ ownership: PEER_OWNERSHIP })
    expect(plan).toContain("establish ownership")
    expect(plan).toContain("unknown.ts")
  })

  test("peer edits with nothing recorded to this session: no staging command at all", () => {
    const plan = planFor({
      ownership: { editedByUs: [], editedByOthers: ["theirs.ts"], unattributed: [] },
    })
    expect(plan).not.toContain("git add")
    expect(plan).toContain("do not stage anything yet")
  })

  test("pull step warns about autostash sweeping peer files when behind", () => {
    const plan = planFor({ ownership: PEER_OWNERSHIP, behind: 2 })
    expect(plan).toContain("--autostash would sweep their work")
    expect(plan).not.toContain("git pull --rebase --autostash")
    // Control: without peer edits the caution is absent.
    const solo = planFor({ ownership: null, behind: 2 })
    expect(solo).not.toContain("--autostash would sweep")
  })
  test("unknown ownership replaces commit, rebase and push commands", () => {
    const plan = planFor({ behind: 2, unknown: { known: false, reason: "missing-session" } })
    expect(plan).toContain("missing-session")
    expect(plan).not.toMatch(/git (add|commit|pull|push|checkout|switch)/)
  })
})

describe("branch and delivery policy", () => {
  const ownership = { editedByUs: ["mine.ts"], editedByOthers: [], unattributed: [] }
  test.each([
    { trunkMode: false, strictNoDirectMain: true, collabMode: "solo" },
    { trunkMode: false, strictNoDirectMain: false, collabMode: "team" },
    { trunkMode: false, strictNoDirectMain: false, collabMode: "relaxed-collab" },
  ] as const)("selects a review branch before proposing a commit on main for %o", (policy) => {
    const plan = planFor({ ownership, policy })
    expect(plan).toContain("feature branch")
    expect(plan).toContain("integration base")
    expect(plan).not.toMatch(/git (?:add|commit|push)/)
  })

  test("conflicting policies leave work in place until resolved", () => {
    const plan = planFor({ ownership, policy: { strictNoDirectMain: true } })
    expect(plan).toContain("swiz settings show --project")
    expect(plan).not.toMatch(/git (?:add|commit|push|switch|checkout)|gh pr create/)
  })

  test("trunk recovery preserves the current feature branch", () => {
    const plan = planFor({ ownership, policy: { branch: "topic", ahead: 1 } })
    expect(plan).toContain("git worktree list")
    expect(plan).not.toMatch(/git push|gh pr create/)
  })

  test("a push cooldown uses the pacing command on a permitted branch", () => {
    const plan = planFor({ ownership, policy: { pushCooldownMinutes: 2 } })
    expect(plan).toContain("swiz push-wait origin main")
    expect(plan).not.toContain("git push origin")
  })

  test("missing or custom tracking prompts a destination check before publishing", () => {
    for (const policy of [{ unresolvedUpstream: true }, { upstream: "fork/topic" }]) {
      const plan = planFor({ ownership, policy })
      expect(plan).toContain("git branch -vv")
      if (policy.unresolvedUpstream) expect(plan).not.toContain("/push")
      else expect(plan).toContain("/push")
      expect(plan).not.toMatch(/git push origin|swiz push-wait origin/)
    }
  })

  test("a clean protected branch can catch up without opening a PR", () => {
    const plan = planFor({
      ownership,
      behind: 1,
      policy: { hasUncommitted: false, trunkMode: false, strictNoDirectMain: true },
    })
    expect(plan).toContain("git pull --rebase --no-autostash")
    expect(plan).not.toMatch(/feature branch|git push|git commit/)
  })
})
