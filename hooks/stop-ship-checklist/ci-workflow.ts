/**
 * GitHub CI workflow collection for the unified ship checklist.
 *
 * Handles CI run polling, filtering (active vs failing), and action plan
 * generation. Uses store-first caching to minimize API calls.
 */

import type { ActionPlanItem } from "../../src/action-plan.ts"
import { getRepoSlug, ghJson, ghJsonViaDaemon, git } from "../../src/git-helpers.ts"
import { noteUnavailableGithubAdvice, optionalGithubCheck } from "../../src/github-advisories.ts"
import { getIssueStore, getIssueStoreReader } from "../../src/issue-store.ts"
import type { StopHookInput } from "../../src/schemas.ts"
import { skillExistsForHookPayload } from "../../src/skill-utils.ts"
import { stopActionId } from "../../src/stop-actions.ts"
import { stopRelevance } from "../../src/stop-urgency.ts"
import {
  resolveCurrentFeatureBranch,
  resolveCurrentGitHubBranch,
} from "../../src/utils/git-utils.ts"
import { pollUntil } from "../../src/utils/poll-until.ts"

import { inspectStartup, startupReport, startupStep } from "./ci-startup.ts"
import type { WorkflowStep } from "./types.ts"

// CI poll budget for the stop-ship checklist. MAX_POLL_MS caps the total
// wall-clock time the hook will spend waiting for in-flight CI to settle;
// POLL_INTERVAL_MS is the gap between fetches. With MAX_POLL_MS=15000 and
// POLL_INTERVAL_MS=5000 the loop does at most 3 sleep iterations (~15s
// wall-clock), keeping the hook well inside its 65s timeout budget. Exported
// so unit tests can pin the bound (issue #509).
export const POLL_INTERVAL_MS = 5_000
export const MAX_POLL_MS = 15_000

export interface CIRun {
  databaseId?: number
  headSha?: string
  attempt?: number
  status: string
  conclusion: string
  workflowName: string
  createdAt: string
  event: string
}

function runListArgs(branch: string): string[] {
  const fields = "databaseId,status,conclusion,workflowName,createdAt,event,headSha,attempt"
  return ["run", "list", "--branch", branch, "--limit", "5", "--json", fields]
}

function relevantRuns(runs: CIRun[]): CIRun[] {
  return runs.filter((r) => r.event !== "dynamic" && r.event !== "workflow_run")
}

/** Runs cached before the last push say nothing about the commit it delivered. */
async function predatesPushedCommit(runs: CIRun[], cwd: string): Promise<boolean> {
  if (runs.length === 0) return false
  const pushedAt = Number(await git(["log", "-1", "--format=%ct", "@{upstream}"], cwd)) * 1000
  return pushedAt > 0 && runs.every((run) => Date.parse(run.createdAt) < pushedAt)
}

async function fetchRuns(branch: string, cwd: string): Promise<CIRun[]> {
  const repo = await getRepoSlug(cwd)
  if (repo) {
    const cached = await getIssueStoreReader().getCiBranchRuns<CIRun>(repo, branch)
    // Partial sync snapshots cannot identify the newest run per workflow.
    // Refresh them rather than treating an unnamed historical failure as current.
    if (
      cached?.every((run) => run.workflowName && run.createdAt && run.event) &&
      !(await predatesPushedCommit(cached, cwd))
    ) {
      return relevantRuns(cached)
    }
  }

  const runs = await ghJsonViaDaemon<CIRun[]>(runListArgs(branch), cwd)
  if (runs === null) {
    noteUnavailableGithubAdvice()
    return []
  }
  if (repo) {
    getIssueStore().upsertCiBranchRuns(repo, branch, runs)
  }
  return relevantRuns(runs)
}

function findActive(runs: CIRun[]): CIRun[] {
  return runs.filter((r) => r.status === "in_progress" || r.status === "queued")
}

function latestByWorkflow(runs: CIRun[]): Map<string, CIRun> {
  const byWorkflow = new Map<string, CIRun>()
  for (const run of runs) {
    const existing = byWorkflow.get(run.workflowName)
    if (!existing || run.createdAt > existing.createdAt) {
      byWorkflow.set(run.workflowName, run)
    }
  }
  return byWorkflow
}

function findFailing(runs: CIRun[]): CIRun[] {
  return [...latestByWorkflow(runs).values()].filter(
    (r) =>
      r.status === "completed" &&
      (r.conclusion === "failure" ||
        r.conclusion === "timed_out" ||
        r.conclusion === "action_required")
  )
}

/**
 * Injection seam for tests: the poll loop accepts a fetcher (defaulting to
 * the real `fetchRuns`) and a sleep function (defaulting to `Bun.sleep`).
 * The default behaviour is unchanged — the extra parameters only exist so
 * unit tests can drive the loop without real subprocesses or real time.
 */
export interface PollDeps {
  fetcher: (branch: string, cwd: string) => Promise<CIRun[]>
  sleep: (ms: number) => Promise<void>
  now: () => number
}

const defaultPollDeps: PollDeps = {
  fetcher: fetchRuns,
  sleep: (ms) => Bun.sleep(ms),
  now: () => Date.now(),
}

export async function pollUntilComplete(
  branch: string,
  cwd: string,
  deps: PollDeps = defaultPollDeps
): Promise<CIRun[]> {
  const { value } = await pollUntil({
    fetch: () => deps.fetcher(branch, cwd),
    isDone: (runs) =>
      findActive(runs).length === 0 ||
      findFailing(runs).some((run) => run.conclusion === "failure"),
    intervalMs: POLL_INTERVAL_MS,
    timeoutMs: MAX_POLL_MS,
    sleep: deps.sleep,
    now: deps.now,
  })
  return value
}

/** Keep failures ahead of verification. Among peers prefer the requested run,
 * then a concrete log to inspect and the most recent evidence. */
export function nextCiRun(runs: CIRun[]): CIRun {
  const relevance = (run: CIRun) =>
    run.databaseId ? stopRelevance(`CI run #${run.databaseId}`) : 0
  return runs.toSorted(
    (a, b) =>
      Number(b.conclusion === "failure") - Number(a.conclusion === "failure") ||
      relevance(b) - relevance(a) ||
      Number(b.conclusion === "action_required") - Number(a.conclusion === "action_required") ||
      Number(b.status === "in_progress") - Number(a.status === "in_progress") ||
      Number(!!b.databaseId) - Number(!!a.databaseId) ||
      b.createdAt.localeCompare(a.createdAt) ||
      (b.databaseId ?? 0) - (a.databaseId ?? 0) ||
      a.workflowName.localeCompare(b.workflowName)
  )[0]!
}

function buildFailingResult(
  branch: string,
  failing: CIRun[],
  payload: Record<string, unknown>
): WorkflowStep {
  const first = nextCiRun(failing)
  const names = failing.map((r) => `${r.workflowName} (${r.conclusion})`).join(", ")
  let summary = `GitHub CI is failing on branch '${branch}'.\n\n`
  summary += `Failing checks (${failing.length}): ${names}\n\n`
  summary += "To view failure logs:\n"
  for (const r of failing)
    summary += r.databaseId
      ? `  gh run view ${r.databaseId} --log-failed\n`
      : `  gh run list --branch ${branch}\n`
  summary += "\n"

  const fixSubSteps: ActionPlanItem[] = []
  if (skillExistsForHookPayload("ci-status", payload)) {
    fixSubSteps.push("/ci-status — Analyze failures and fix them")
  }
  fixSubSteps.push(
    "View failure details: gh run view <run-id> --log-failed",
    "Fix the failing code (type errors, test failures, lint issues)",
    "Run checks locally: bun run typecheck && bun run lint && bun test",
    "Commit and push the fix",
    "Wait for CI to go green: gh run watch <run-id> --exit-status"
  )

  const trackSubSteps: ActionPlanItem[] = [
    "Verify this failure predates your changes and is a known recurring pattern",
    "File a GitHub issue titled with the workflow name and run ID, including the conclusion and log evidence",
    "Include the new issue URL in your EOD summary as ownership evidence",
    "Stop is acceptable once the tracking issue is filed and linked in the summary",
  ]

  return {
    kind: "ci",
    summary,
    action: {
      id: stopActionId(String(payload.cwd ?? ""), "ci", branch),
      kind: first.conclusion === "failure" ? "repair" : "verify",
      state: first.conclusion === "failure" ? "failed" : "unverified",
      title: `Resolve failing CI on ${branch}`,
      reason: `Failing checks: ${first.workflowName} (${first.conclusion}).`,
      instruction: first.databaseId
        ? `Inspect the failure on ${branch} with \`gh run view ${first.databaseId} --log-failed\`.`
        : `Inspect the latest failed run on ${branch} with /ci-status.`,
      doneWhen: "The required checks pass, or an allowed, owned exception is evidenced.",
    },
    planSteps: [
      "Preferred: fix CI before stopping:",
      fixSubSteps,
      "Alternative (known recurring failure only): file a tracking issue:",
      trackSubSteps,
    ],
  }
}

function buildActiveResult(
  branch: string,
  active: CIRun[],
  payload: Record<string, unknown>
): WorkflowStep {
  const first = nextCiRun(active)
  const names = active.map((r) => `${r.workflowName} (${r.status})`).join(", ")
  let summary = `GitHub CI is still running on branch '${branch}' after waiting ${MAX_POLL_MS / 1000}s.\n\n`
  summary += `Active checks (${active.length}): ${names}\n\n`

  const waitSubSteps: ActionPlanItem[] = []
  if (skillExistsForHookPayload("ci-status", payload)) {
    waitSubSteps.push("/ci-status — Check results once CI completes")
  }
  waitSubSteps.push(
    `gh run list --branch ${branch}`,
    "gh run watch <run-id> --exit-status",
    "Once complete: if passing → stop. If failing → fix before stopping."
  )

  return {
    kind: "ci",
    summary,
    action: {
      id: stopActionId(String(payload.cwd ?? ""), "ci", branch),
      kind: "verify",
      state: "waiting",
      title: `Verify CI on ${branch}`,
      reason: `${first.workflowName} on ${branch} is ${first.status === "queued" ? "queued" : "still running"}.`,
      instruction: first.databaseId
        ? `Verify the result with \`gh run view ${first.databaseId} --json status,conclusion,jobs\`.`
        : "Check the current run with /ci-status.",
      doneWhen: "The required CI outcomes are verified.",
    },
    planSteps: ["Wait for CI to complete, then check results:", waitSubSteps],
  }
}

/** A retry can finish while the failed branch snapshot is still cached. */
async function refreshReportedRun(
  branch: string,
  cwd: string,
  previous: CIRun,
  input: StopHookInput
) {
  const report = await startupReport(input, previous)
  if (!report) return null
  // Use a live read without the daemon's stale fallback for a possible acknowledgement.
  const runs = await optionalGithubCheck(() => ghJson<CIRun[]>(runListArgs(branch), cwd)).catch(
    () => null
  )
  if (!Array.isArray(runs)) return null
  const fresh = relevantRuns(runs)
  const current = latestByWorkflow(fresh).get(previous.workflowName)
  if (!current?.headSha || current.headSha !== (await git(["rev-parse", "HEAD"], cwd))) return null
  return { current, report, failing: findFailing(fresh), active: findActive(fresh) }
}

async function diagnoseFailure(
  branch: string,
  failing: CIRun[],
  input: StopHookInput,
  refreshed: Awaited<ReturnType<typeof refreshReportedRun>>
): Promise<WorkflowStep> {
  const cwd = input.cwd ?? process.cwd()
  const first = nextCiRun(failing)
  const startup = await inspectStartup(first, cwd)
  if (!startup) return buildFailingResult(branch, failing, input)

  const others = failing.filter((r) => r !== first)
  if (others.length) {
    const result = buildFailingResult(branch, others, input)
    result.summary += startupStep(startup, cwd, false).summary
    return result
  }
  const acknowledged =
    refreshed?.current === first &&
    refreshed.report === startup.receipt &&
    first.attempt === startup.attempt &&
    first.headSha === startup.sha
  return startupStep(startup, cwd, acknowledged)
}

async function failureStep(
  branch: string,
  failing: CIRun[],
  input: StopHookInput
): Promise<WorkflowStep | null> {
  const cwd = input.cwd ?? process.cwd()
  const refreshed =
    failing.length === 1 ? await refreshReportedRun(branch, cwd, failing[0]!, input) : null
  if (!refreshed) return await diagnoseFailure(branch, failing, input, null)
  const { current, active } = refreshed
  if (active.length) return buildActiveResult(branch, active, input)
  if (refreshed.failing.length)
    return await diagnoseFailure(branch, refreshed.failing, input, refreshed)
  if (current.status === "completed" && current.conclusion === "success") return null
  return await diagnoseFailure(branch, failing, input, null)
}

/**
 * Evaluate GitHub CI workflow: poll for active/failing runs and return
 * a structured workflow step if CI is blocking, or null if not blocking.
 *
 * Fail-open: returns null on missing prerequisites (no branch, no GitHub remote, no gh CLI).
 */
export async function collectCiWorkflow(
  input: StopHookInput,
  includeDefaultBranch = false
): Promise<WorkflowStep | null> {
  const cwd = input.cwd ?? process.cwd()

  try {
    const branch = await (includeDefaultBranch
      ? resolveCurrentGitHubBranch(cwd)
      : resolveCurrentFeatureBranch(cwd))
    if (!branch) return null

    const relevant = await pollUntilComplete(branch, cwd)
    if (!relevant.length) return null

    const failing = findFailing(relevant)
    if (failing.length > 0) {
      return await failureStep(branch, failing, input).catch(() =>
        buildFailingResult(branch, failing, input)
      )
    }

    const stillActive = findActive(relevant)
    if (stillActive.length > 0)
      return buildActiveResult(branch, stillActive, input as Record<string, unknown>)

    return null
  } catch {
    // Fail-open: any error returns null
    return null
  }
}
