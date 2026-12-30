import { z } from "zod"
import { getRepoSlug, ghJson } from "../../src/git-helpers.ts"
import { deferredGithubCheck, optionalGithubCheck } from "../../src/github-advisories.ts"
import type { StopHookInput } from "../../src/schemas.ts"
import { stopActionId } from "../../src/stop-actions.ts"
import { extractLastAssistantText } from "../../src/transcript-extract.ts"
import {
  getRegisteredDispatchSessionLines,
  getTranscriptSummary,
  readCurrentSessionLines,
} from "../../src/transcript-summary.ts"
import type { CIRun } from "./ci-workflow.ts"
import type { WorkflowStep } from "./types.ts"

const jobsResponse = z.object({
  total_count: z.number().int(),
  jobs: z.array(
    z.object({
      run_id: z.number().int(),
      run_attempt: z.number().int().positive(),
      head_sha: z.string().regex(/^[a-f0-9]{40}$/),
      status: z.literal("completed"),
      conclusion: z.enum(["failure", "success", "skipped", "neutral"]),
      steps: z.array(z.unknown()),
      check_run_url: z.string(),
    })
  ),
})

const annotations = z.array(z.object({ annotation_level: z.string(), message: z.string() }))

// Do not relay arbitrary annotation text into the agent's instructions. A failed
// step mentioning billing, or a missing log alone, is not a startup diagnosis.
function startupCause(value: unknown): string | undefined {
  const parsed = annotations.safeParse(value)
  for (const entry of parsed.data ?? []) {
    if (entry.annotation_level !== "failure") continue
    const message = entry.message.normalize("NFKC")
    if (!/^(?:the|this) job was not started because /i.test(message)) continue
    if (/\b(?:billing|payments?|spending limit|paid minutes|included minutes)\b/i.test(message))
      return "GitHub Actions billing or spending limits prevented startup"
    if (/\b(?:account is locked|actions (?:is|has been) disabled|runner quota)\b/i.test(message))
      return "GitHub Actions account or runner restrictions prevented startup"
  }
  return undefined
}

async function lastResponse(input: StopHookInput): Promise<string> {
  if (typeof input.last_assistant_message === "string") return input.last_assistant_message
  const lines =
    getRegisteredDispatchSessionLines(input) ??
    getTranscriptSummary(input)?.sessionLines ??
    (input.transcript_path ? await readCurrentSessionLines(input.transcript_path) : null)
  return extractLastAssistantText(lines ?? [])
}

export interface StartupFailure {
  check: string
  cause?: string
  receipt: string
  attempt: number
  sha: string
}

type Job = z.infer<typeof jobsResponse>["jobs"][number]

/** A real failed step takes precedence, even if a sibling job never started. */
function emptyJobChecks(repo: string, first: Job, failed: Job[]): string[] | null {
  const checks: string[] = []
  for (const job of failed) {
    if (
      job.run_id !== first.run_id ||
      job.run_attempt !== first.run_attempt ||
      job.head_sha !== first.head_sha ||
      job.steps.length
    )
      return null
    const match = job.check_run_url.match(/\/repos\/([^/]+\/[^/]+)\/check-runs\/([1-9]\d*)$/)
    if (match?.[1]?.toLowerCase() !== repo.toLowerCase()) return null
    checks.push(`repos/${repo}/check-runs/${match[2]}/annotations`)
  }
  return checks
}

async function inspectAnnotations(checks: string[], cwd: string) {
  // Bound fan-out on large matrices. Never acknowledge a partially checked run.
  const causes = await Promise.all(
    checks
      .slice(0, 3)
      .map(async (path) => startupCause(await ghJson(["api", path], cwd).catch(() => null)))
  )
  const unknown = causes.findIndex((cause) => !cause)
  const unchecked = unknown === -1 ? causes.length : unknown
  const check = checks[unchecked]
  return check ? { check } : { check: checks[0]!, cause: causes[0] }
}

async function inspectJobs(run: CIRun, cwd: string): Promise<StartupFailure | null> {
  const repo = await getRepoSlug(cwd)
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return null
  const url = `repos/${repo}/actions/runs/${run.databaseId}/jobs?filter=latest&per_page=100`
  const response = jobsResponse.safeParse(await ghJson(["api", url, "--cache", "0s"], cwd))
  if (!response.success || response.data.jobs.length !== response.data.total_count) return null
  const failed = response.data.jobs.filter((job) => job.conclusion === "failure")
  const first = failed[0]
  if (!first || first.run_id !== run.databaseId) return null
  const checks = emptyJobChecks(repo, first, failed)
  if (!checks) return null
  return {
    ...(await inspectAnnotations(checks, cwd)),
    receipt: `CI unavailable for run ${run.databaseId} attempt ${first.run_attempt} at ${first.head_sha}.`,
    attempt: first.run_attempt,
    sha: first.head_sha,
  }
}

/** Optional diagnostics cannot turn an already observed failure into a pass. */
export async function inspectStartup(run: CIRun, cwd: string): Promise<StartupFailure | null> {
  if (run.conclusion !== "failure" || !Number.isSafeInteger(run.databaseId) || !run.databaseId)
    return null
  const result = await optionalGithubCheck(() => inspectJobs(run, cwd)).catch(() => null)
  return result === deferredGithubCheck ? null : result
}

/** The report is a hint to refresh. Only fresh job and branch evidence can confirm it. */
export async function startupReport(input: StopHookInput, run: CIRun): Promise<string | undefined> {
  if (!input.session_id || !run.databaseId) return undefined
  const text = await lastResponse(input).catch(() => "")
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith(`CI unavailable for run ${run.databaseId} attempt `))
}

export function startupStep(
  diagnosis: StartupFailure,
  cwd: string,
  acknowledged: boolean
): WorkflowStep {
  const { cause, check, receipt } = diagnosis
  const reason = cause
    ? `CI failed. ${cause}. The affected job did not run.`
    : "CI failed before any job steps were recorded. The cause is unverified."
  const lookup = `gh api ${check}`
  const instruction = cause
    ? `Report the blocker with this line in your summary: \`${receipt}\``
    : `Inspect the check annotations with \`${lookup}\`.`
  const doneWhen = cause
    ? "The unavailable attempt is reported. A passing rerun is still required for delivery."
    : "The startup cause is verified or the required checks pass."
  return {
    kind: "ci",
    summary: [reason, cause && receipt, `Check annotations: ${lookup}`].filter(Boolean).join("\n"),
    planSteps: [instruction, doneWhen],
    action: {
      id: stopActionId(cwd, "ci", receipt),
      kind: cause ? "handoff" : "verify",
      state: "failed",
      title: cause ? "Report unavailable CI" : "Investigate missing job logs",
      reason,
      instruction,
      doneWhen,
    },
    ...(cause ? { startup: { acknowledged } } : {}),
  }
}
