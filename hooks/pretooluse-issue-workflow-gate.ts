#!/usr/bin/env bun

/**
 * PreToolUse hook: In work-on-issue workflows, enforce that:
 * 1. GitHub connectivity or remote-ref sync evidence exists before implementation.
 * 2. If a linked PR is discovered, the worktree matches its head branch (or routes to
 *    work-on-prs).
 * 3. If a target branch is declared, the worktree is on that branch.
 *
 * Dual-mode: SwizToolHook + runSwizHookAsMain.
 */

import { git } from "../src/git-helpers.ts"
import { isGitRepoForHookPayload } from "../src/repository-capability.ts"
import {
  preToolUseDeny,
  runSwizHookAsMain,
  type SwizHookOutput,
  type SwizToolHook,
} from "../src/SwizHook.ts"
import { toolHookInputSchema } from "../src/schemas.ts"
import {
  hasSkillInSessionLines,
  hasSkillUsedInProjectRecently,
  resolveSkillFilePathForHookPayload,
  skillAdvice,
} from "../src/skill-utils.ts"
import { readHookTasks } from "../src/tasks/task-recovery.ts"
import { isCodeChangeTool, isShellTool } from "../src/tool-matchers.ts"
import { linesAfterLatestUserMessage } from "../src/transcript-utils.ts"
import {
  branchReferenceAliases,
  branchReferencesAlign,
  normalizeBranchReference,
} from "../src/utils/branch-reference.ts"
import { quotePosixShellArg } from "../src/utils/shell-patterns.ts"
import { resolveSessionLines } from "../src/utils/transcript.ts"
import {
  getRepositoryWorkflowHookContext,
  localBranchStep,
  parseAssistantContent,
  prHeadAlignmentSteps,
} from "./repository-workflow-hook-utils.ts"

const WORKFLOW_SKILL = "work-on-issue"
const PR_WORKFLOW_SKILL = "work-on-prs"

/** Task-subject patterns that require a specific skill to be invoked first. */
const TASK_SKILL_GATES: Array<{
  pattern: RegExp
  skill: string
  title: string
  body: string
}> = [
  {
    pattern: /^work\s+on\s+issue\s+#\d+/i,
    skill: WORKFLOW_SKILL,
    title: "Issue workflow required",
    body: "File edits and shell commands are blocked until the issue workflow has been started.",
  },
  {
    pattern: /^push\s+#\d+/i,
    skill: "push",
    title: "Push workflow required",
    body: "File edits and shell commands are blocked until the push workflow has been started.",
  },
]

async function getActiveTasks(
  sessionId: string,
  cwd: string,
  home?: string
): Promise<Array<{ subject: string; status: string }>> {
  return await readHookTasks({ session_id: sessionId, cwd }, home)
}

async function findActiveTaskGate(
  sessionId: string,
  cwd: string,
  home?: string
): Promise<(typeof TASK_SKILL_GATES)[number] | null> {
  const tasks = await getActiveTasks(sessionId, cwd, home)
  const inProgress = tasks.filter((t) => t.status === "in_progress")
  for (const gate of TASK_SKILL_GATES) {
    if (inProgress.some((t) => gate.pattern.test(t.subject))) return gate
  }
  return null
}

function buildMissingSkillMessage(
  gate: (typeof TASK_SKILL_GATES)[number],
  path: string | null
): string {
  const fallback = path
    ? `If the Skill tool is unavailable, read it directly with \`cat ${quotePosixShellArg(path)}\`.`
    : "If unavailable, check the installed skills for this project."
  return `**${gate.title}.**\n\n${gate.body}\n\nUse /${gate.skill} to begin. ${fallback}`
}

// Bash commands that are blocked before the workflow preconditions are satisfied
const GIT_COMMIT_RE = /\bgit\s+commit\b/
const GIT_REBASE_RE = /\bgit\s+rebase\b/
const GIT_MERGE_RE = /\bgit\s+merge\b/
const GIT_CHERRY_PICK_RE = /\bgit\s+cherry-pick\b/

// Remote-ref refresh counts as existing-work sync evidence (AC #2)
const GIT_FETCH_RE = /\bgit\s+fetch\b/

// Any gh command that touches issues/PRs/auth counts as GitHub connectivity evidence
const GH_ACTIVITY_RE =
  /\bgh\s+(?:auth\s+status\b|api\s+(?:user\b|repos\/)|issue\s+(?:view|list)\b|pr\s+(?:view|list)\b)/

// git checkout/switch to an existing branch (not -b/-B): alignment commands
const GIT_CHECKOUT_PLAIN_RE = /\bgit\s+(?:checkout|switch)\s+(?!-[bB])\S+/

const BRANCH_VALUE_PATTERN = "[`'\"<]*([a-zA-Z0-9][a-zA-Z0-9._/-]*)[`'\">]*"

// PR head branch from transcript text (same patterns as pr-head-checkout-gate)
const PR_HEAD_BRANCH_RE = new RegExp(
  "\\b(?:head\\s*=\\s*|head\\s+branch\\s*:\\s*|PR\\s+head\\s*:\\s*|head\\s+ref\\s*:\\s*|headRefName[\"'\\s]*:[\"'\\s]*)" +
    BRANCH_VALUE_PATTERN,
  "i"
)

// Target branch from transcript text.
const TARGET_BRANCH_RE = new RegExp(
  `\\btarget\\s+branch\\b\\s*(?::|=|\\bis\\b)\\s*${BRANCH_VALUE_PATTERN}`,
  "i"
)

// ── Transcript scanning ───────────────────────────────────────────────────────

interface ScanResult {
  inWorkflow: boolean
  routedToPrs: boolean
  hasFetch: boolean
  hasGhActivity: boolean
  prHeadBranch: string | null
  targetBranch: string | null
}

function createScanResult(): ScanResult {
  return {
    inWorkflow: false,
    routedToPrs: false,
    hasFetch: false,
    hasGhActivity: false,
    prHeadBranch: null,
    targetBranch: null,
  }
}

function extractBranch(text: string, re: RegExp): string | null {
  const match = re.exec(text)
  if (!match) return null
  return normalizeBranchReference(match[1] ?? "")
}

function updateSkillState(result: ScanResult, block: Record<string, any>): void {
  if (block?.type !== "tool_use" || block.name !== "Skill") return
  const input = block.input as Record<string, any> | null | undefined
  const skillName = String(input?.skill ?? "").toLowerCase()
  if (skillName === WORKFLOW_SKILL) result.inWorkflow = true
  if (skillName === PR_WORKFLOW_SKILL) result.routedToPrs = true
}

function updateShellEvidence(result: ScanResult, block: Record<string, any>): void {
  if (block?.type !== "tool_use" || !isShellTool(String(block.name ?? ""))) return
  const command = String((block.input as Record<string, any>)?.command ?? "")
  if (GIT_FETCH_RE.test(command)) result.hasFetch = true
  if (GH_ACTIVITY_RE.test(command)) result.hasGhActivity = true
}

function updateBranchState(result: ScanResult, block: Record<string, any>): void {
  if (block?.type !== "text" || typeof block.text !== "string") return
  const prBranch = extractBranch(block.text, PR_HEAD_BRANCH_RE)
  if (prBranch) result.prHeadBranch = prBranch
  const targetBranch = extractBranch(block.text, TARGET_BRANCH_RE)
  if (targetBranch) result.targetBranch = targetBranch
}

function updateScanResult(result: ScanResult, content: unknown[]): void {
  for (const block of content) {
    const candidate = block as Record<string, any>
    updateSkillState(result, candidate)
    updateShellEvidence(result, candidate)
    updateBranchState(result, candidate)
  }
}

function scanLines(lines: string[]): ScanResult {
  const result = createScanResult()

  for (const line of linesAfterLatestUserMessage(lines)) {
    const content = parseAssistantContent(line)
    if (content) updateScanResult(result, content)
  }

  return result
}

// ── Command classification ────────────────────────────────────────────────────

function isBlockedBashCommand(command: string): boolean {
  return (
    GIT_COMMIT_RE.test(command) ||
    GIT_REBASE_RE.test(command) ||
    GIT_MERGE_RE.test(command) ||
    GIT_CHERRY_PICK_RE.test(command)
  )
}

function isCheckoutToBranch(command: string, branch: string): boolean {
  return (
    GIT_CHECKOUT_PLAIN_RE.test(command) &&
    branchReferenceAliases(branch).some((b) => command.includes(b))
  )
}

interface WorkflowEvaluationContext {
  command: string
  cwd: string
  isCodeChange: boolean
  isShell: boolean
  sessionId: string
  toolName: string
  transcriptPath: string
}

function getIssueWorkflowContext(
  hookInput: ReturnType<typeof toolHookInputSchema.parse>
): WorkflowEvaluationContext {
  const baseContext = getRepositoryWorkflowHookContext(hookInput)
  return {
    ...baseContext,
    isCodeChange: isCodeChangeTool(baseContext.toolName),
    isShell: isShellTool(baseContext.toolName),
    sessionId: String((hookInput as Record<string, unknown>).session_id ?? ""),
  }
}

async function evaluateActiveTaskGate(
  activeTaskGate: (typeof TASK_SKILL_GATES)[number] | null,
  lines: string[],
  context: WorkflowEvaluationContext,
  hookInput: ReturnType<typeof toolHookInputSchema.parse>,
  home?: string
): Promise<SwizHookOutput | null> {
  if (!activeTaskGate) return null
  const resolvedHome = home ?? process.env.HOME ?? ""
  const usedInTranscript = hasSkillInSessionLines(lines, activeTaskGate.skill)
  if (usedInTranscript) return null
  const usedRecently = resolvedHome
    ? await hasSkillUsedInProjectRecently(activeTaskGate.skill, context.cwd, resolvedHome)
    : false
  if (usedRecently) return null
  const path = resolveSkillFilePathForHookPayload(activeTaskGate.skill, hookInput, context.cwd)
  // Allow only the advertised standalone read, never a read chained to another command.
  if (context.isShell && path && context.command.trim() === `cat ${quotePosixShellArg(path)}`)
    return null
  return preToolUseDeny(buildMissingSkillMessage(activeTaskGate, path))
}

function checkLinkedPrAlignment(
  scan: ScanResult,
  currentBranch: string,
  command: string,
  isShell: boolean
): SwizHookOutput | null {
  const prHeadBranch = scan.prHeadBranch
  if (!prHeadBranch || branchReferencesAlign(currentBranch, prHeadBranch) || scan.routedToPrs) {
    return null
  }
  if (isShell && isCheckoutToBranch(command, prHeadBranch)) return {}
  return preToolUseDeny(buildLinkedPrDenyMessage(currentBranch, prHeadBranch))
}

function checkTargetBranchAlignment(
  scan: ScanResult,
  currentBranch: string,
  command: string,
  isShell: boolean
): SwizHookOutput | null {
  const targetBranch = scan.targetBranch
  if (!targetBranch || branchReferencesAlign(currentBranch, targetBranch)) return null
  if (isShell && isCheckoutToBranch(command, targetBranch)) return {}
  return preToolUseDeny(buildBranchAlignDenyMessage(currentBranch, targetBranch))
}

async function shouldEvaluateWorkflow(
  hookInput: ReturnType<typeof toolHookInputSchema.parse>,
  context: WorkflowEvaluationContext
): Promise<boolean> {
  if (!context.isCodeChange && !context.isShell) return false
  const isGitRepo = await isGitRepoForHookPayload(hookInput as Record<string, unknown>, context.cwd)
  if (!isGitRepo) return false
  return Boolean(context.transcriptPath)
}

async function resolveActiveTaskGate(
  context: WorkflowEvaluationContext,
  home?: string
): Promise<(typeof TASK_SKILL_GATES)[number] | null> {
  if (!context.sessionId) return null
  return await findActiveTaskGate(context.sessionId, context.cwd, home)
}

function isNonBlockedShell(context: WorkflowEvaluationContext): boolean {
  return context.isShell && !isBlockedBashCommand(context.command)
}

async function evaluateWorkflowState(
  lines: string[],
  context: WorkflowEvaluationContext
): Promise<SwizHookOutput> {
  const scan = scanLines(lines)
  if (!scan.inWorkflow) return {}
  if (!scan.hasFetch && !scan.hasGhActivity) {
    return preToolUseDeny(buildPreflightDenyMessage(context.toolName))
  }

  const currentBranch = (await git(["branch", "--show-current"], context.cwd)).trim()
  if (!currentBranch) return {}

  const prResult = checkLinkedPrAlignment(scan, currentBranch, context.command, context.isShell)
  if (prResult) return prResult
  return checkTargetBranchAlignment(scan, currentBranch, context.command, context.isShell) ?? {}
}

// ── Denial messages ───────────────────────────────────────────────────────────

function buildPreflightDenyMessage(toolName: string): string {
  const header =
    `**Issue workflow preflight required.**\n\n` +
    `\`${toolName}\` is blocked: no GitHub connectivity check or remote-ref sync has been ` +
    `found in the transcript yet. The \`work-on-issue\` workflow requires verifying existing ` +
    `work before implementation begins.`

  const steps = [
    "Check GitHub connectivity: `gh auth status && gh api user -q '.login'`",
    "Refresh remote refs: `git fetch origin --prune`",
    "Check for existing PRs: `gh pr list --state open --search '#<issue-number>'`",
    `Retry this \`${toolName}\` call after the existing-work check completes`,
  ]

  const advice = skillAdvice(
    WORKFLOW_SKILL,
    "Use the /work-on-issue skill to run the full preflight sequence.",
    [
      "Run the GitHub connectivity preflight:",
      "  gh auth status",
      "  gh api user -q '.login'",
      "",
      "Refresh remote refs (sync evidence):",
      "  git fetch origin --prune",
      "",
      "Check for existing work:",
      "  gh pr list --state open --search '#<issue-number>'",
      "  git branch -r",
    ].join("\n")
  )

  return [header, steps.map((s, i) => `${i + 1}. ${s}`).join("\n"), advice].join("\n\n")
}

function buildLinkedPrDenyMessage(currentBranch: string, prHeadBranch: string): string {
  const header =
    `**Linked PR requires checkout or workflow routing.**\n\n` +
    `Implementation is blocked: a linked PR with head branch \`${prHeadBranch}\` was found ` +
    `but the current branch is \`${currentBranch}\`.`

  const steps = [
    "Route linked PR work through `/work-on-prs`.",
    ...prHeadAlignmentSteps(prHeadBranch),
  ]

  return [header, steps.map((s, i) => `${i + 1}. ${s}`).join("\n")].join("\n\n")
}

function buildBranchAlignDenyMessage(currentBranch: string, targetBranch: string): string {
  const header =
    `**Worktree not on the declared target branch.**\n\n` +
    `Implementation is blocked: the transcript declares target branch \`${targetBranch}\` ` +
    `but the current branch is \`${currentBranch}\`.`

  const steps = [
    localBranchStep(targetBranch),
    "If the declaration is stale, verify the intended branch and base, then state both again in an assistant message. For new trunk work, use the configured default in the primary checkout.",
    "For a missing target, check existing PRs before creating any branch. Only create one if project policy permits it, from the declared integration base.",
    "Verify `git branch --show-current` before retrying.",
  ]

  return [header, steps.map((s, i) => `${i + 1}. ${s}`).join("\n")].join("\n\n")
}

// ── Main ─────────────────────────────────────────────────────────────────────

export async function evaluateIssueWorkflowGate(
  input: unknown,
  _home?: string
): Promise<SwizHookOutput> {
  const hookInput = toolHookInputSchema.parse(input)
  const context = getIssueWorkflowContext(hookInput)

  if (!(await shouldEvaluateWorkflow(hookInput, context))) return {}
  const activeTaskGate = await resolveActiveTaskGate(context, _home)

  // Ordinary shell commands only need transcript evidence when an active task
  // subject requires a skill. This is the overwhelmingly common fast path.
  if (isNonBlockedShell(context) && !activeTaskGate) return {}

  const lines = await resolveSessionLines(hookInput as Record<string, any>, context.transcriptPath)

  // Task-subject skill gate — blocks until the required skill is invoked.
  const taskGateResult = await evaluateActiveTaskGate(
    activeTaskGate,
    lines,
    context,
    hookInput,
    _home
  )
  if (taskGateResult) return taskGateResult

  // Non-blocked shell commands are exempt from workflow/preflight checks
  if (isNonBlockedShell(context)) return {}
  return await evaluateWorkflowState(lines, context)
}

const issueWorkflowGate: SwizToolHook = {
  name: "pretooluse-issue-workflow-gate",
  event: "preToolUse",
  timeout: 5,
  run(input) {
    return evaluateIssueWorkflowGate(input)
  },
}

export default issueWorkflowGate

if (import.meta.main) {
  await runSwizHookAsMain(issueWorkflowGate)
}
