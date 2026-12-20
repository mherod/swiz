#!/usr/bin/env bun

// PreCommit hook: Validate final staged snapshots, including those produced by commit -a.
// Dispatched by lefthook pre-commit via `swiz dispatch preCommit`.
// Uses the blocking strategy — returns blockStopObj to fail the commit.

import { git } from "../src/git-helpers.ts"
import { type GitRepoResolver, isGitRepoForHookPayload } from "../src/repository-capability.ts"
import type { SwizHook, SwizHookOutput } from "../src/SwizHook.ts"
import { runSwizHookAsMain } from "../src/SwizHook.ts"
import { preCommitHookInputSchema } from "../src/schemas.ts"
import { blockStopObj } from "../src/utils/hook-response.ts"
import {
  findStagedHomePathMatches,
  formatStagedHomePathDenyReason,
  getStagedAddedOrModifiedPaths,
  resolveAbsoluteHomePath,
} from "./pretooluse-no-home-paths.ts"

const CONFLICT_MARKER_RE = /^[<>=]{7}( |$)/
/**
 * A focused test is always a call (`fit(`, `test.only(`, `it.only.each(`). Requiring the call
 * keeps the English word "fit" in a comment from being reported as one.
 */
const FOCUSED_TEST_RE = /\b(?:describe\.only|it\.only|test\.only|fdescribe|fit)(?:\.\w+)*[(`]/

export function isFocusedTestLine(line: string): boolean {
  return FOCUSED_TEST_RE.test(line)
}

const STAGED_SOURCE_RE = /\.(ts|tsx|js|jsx|mjs|cjs)$/
/** Files excluded from focused test scanning — hook/test files legitimately reference these patterns. */
const FOCUSED_TEST_EXCLUDE_RE = /^hooks\/|\.test\.(ts|tsx|js|jsx)$|__tests__\//

async function getStagedDiff(cwd: string): Promise<string> {
  return (
    (await git(
      ["diff", "--cached", "--no-ext-diff", "--no-color", "--dst-prefix=b/", "-U0"],
      cwd
    )) ?? ""
  )
}

interface Finding {
  file: string
  line: string
  issue: string
}

function scanDiff(diff: string): Finding[] {
  const findings: Finding[] = []
  let currentFile = ""

  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) {
      // Git appends a tab to unquoted paths containing spaces.
      currentFile = line.slice(6).replace(/\t$/, "")
      continue
    }
    if (!line.startsWith("+") || line.startsWith("+++")) continue

    const addedLine = line.slice(1)

    if (CONFLICT_MARKER_RE.test(addedLine)) {
      findings.push({ file: currentFile, line: addedLine.slice(0, 80), issue: "conflict marker" })
    }

    if (
      STAGED_SOURCE_RE.test(currentFile) &&
      !FOCUSED_TEST_EXCLUDE_RE.test(currentFile) &&
      isFocusedTestLine(addedLine)
    ) {
      findings.push({
        file: currentFile,
        line: addedLine.trim().slice(0, 80),
        issue: "focused test",
      })
    }
  }

  return findings
}

function formatReason(findings: Finding[]): string {
  const conflicts = findings.filter((f) => f.issue === "conflict marker")
  const focused = findings.filter((f) => f.issue === "focused test")

  const parts: string[] = []

  if (conflicts.length > 0) {
    parts.push("Merge conflict markers found in staged files:")
    for (const f of conflicts) parts.push(`  ${f.file}: ${f.line}`)
  }

  if (focused.length > 0) {
    parts.push("Focused tests found in staged files (.only/fit/fdescribe):")
    for (const f of focused) parts.push(`  ${f.file}: ${f.line}`)
  }

  return parts.join("\n")
}

/** Check the current index from its root. The native hook repeats this on Git's final snapshot. */
export async function stagedSnapshotProblem(cwd: string): Promise<string | null> {
  const stagedFiles = await getStagedAddedOrModifiedPaths(cwd)
  if (stagedFiles.length === 0) return null
  const homePath = resolveAbsoluteHomePath(process.env.HOME)
  const [homePathMatches, diff] = await Promise.all([
    homePath ? findStagedHomePathMatches(cwd, homePath, stagedFiles) : Promise.resolve([]),
    getStagedDiff(cwd),
  ])
  if (homePathMatches.length) return formatStagedHomePathDenyReason(homePathMatches)
  const findings = scanDiff(diff)
  return findings.length ? formatReason(findings) : null
}

export async function evaluatePrecommitStagedValidation(
  input: unknown,
  resolveGitRepo?: GitRepoResolver
): Promise<SwizHookOutput> {
  try {
    const parsed = preCommitHookInputSchema.parse(input)
    const cwd = parsed.cwd ?? process.cwd()

    if (!(await isGitRepoForHookPayload(parsed, cwd, resolveGitRepo))) return {}

    const reason = await stagedSnapshotProblem(cwd)
    return reason ? blockStopObj(reason) : {}
  } catch {
    return {}
  }
}

const precommitStagedValidation: SwizHook<Record<string, any>> = {
  name: "precommit-staged-validation",
  event: "preCommit",
  scheduled: true,
  timeout: 10,
  run(input) {
    return evaluatePrecommitStagedValidation(input)
  },
}

export default precommitStagedValidation

if (import.meta.main) {
  await runSwizHookAsMain(precommitStagedValidation)
}
