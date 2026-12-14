/**
 * Deterministic filler next-step suggestions when AI backends are unavailable.
 *
 * Produces context-aware suggestions based on:
 * - Edited file paths from the session
 * - Git status (uncommitted changes, unpushed commits)
 * - Task completion state
 *
 * Reusable by any hook that needs a fallback suggestion without AI.
 */

import { getUnpushedCommitCount, git } from "../../src/git-helpers.ts"
import { isGitRepoForHookPayload } from "../../src/repository-capability.ts"
import { readHookTasks } from "../../src/tasks/task-recovery.ts"

export interface FillerContext {
  cwd: string
  sessionId?: string
  skipGit?: boolean
  editedFiles?: string[]
  input?: object
}

interface GitState {
  dirtyCount: number
  unpushedCount: number
  branch: string
}

async function getGitState(cwd: string, input: object): Promise<GitState | null> {
  if (!(await isGitRepoForHookPayload(input, cwd))) return null

  const [status, branch, unpushedCount] = await Promise.all([
    git(["status", "--porcelain"], cwd).catch(() => ""),
    git(["branch", "--show-current"], cwd).catch(() => "main"),
    getUnpushedCommitCount(cwd).catch(() => 0),
  ])
  const statusText = typeof status === "string" ? status : ""
  const branchText = typeof branch === "string" && branch.trim() ? branch : "main"

  return {
    dirtyCount: statusText.split("\n").filter(Boolean).length,
    unpushedCount,
    branch: branchText.trim(),
  }
}

async function getNextIncompleteTask(sessionId: string, ctx: FillerContext): Promise<string> {
  const tasks = await readHookTasks({ ...ctx.input, cwd: ctx.cwd, session_id: sessionId })
  const next =
    tasks.find((t) => t.status === "in_progress") ?? tasks.find((t) => t.status === "pending")
  return next ? `Resume task #${next.id}: ${next.subject}.` : ""
}

function suggestFromGitState(gitState: GitState | null): string {
  if (!gitState) return ""
  if (gitState.dirtyCount > 0) {
    return `Commit ${gitState.dirtyCount} uncommitted file(s) before stopping. Use /commit to stage and commit.`
  }
  if (gitState.unpushedCount > 0) {
    return `Push ${gitState.unpushedCount} unpushed commit(s) to origin/${gitState.branch}. Use /push.`
  }
  return ""
}

function suggestFromEditedFiles(editedFiles: string[] | undefined): string {
  if (!editedFiles || editedFiles.length === 0) return ""
  const hasTests = editedFiles.some((f) => /\.test\.|\.spec\./.test(f))
  const hasHooks = editedFiles.some((f) => f.startsWith("hooks/"))
  if (hasHooks && !hasTests) {
    return "Run tests for the edited hook files to verify they work correctly."
  }
  if (editedFiles.length > 5) {
    return "Review the breadth of changes made this session and verify nothing was missed."
  }
  return ""
}

/**
 * Build a deterministic filler next-step suggestion.
 * Returns "" if no useful suggestion can be derived.
 */
export async function buildFillerSuggestion(ctx: FillerContext): Promise<string> {
  const { cwd, sessionId, editedFiles, input = {} } = ctx

  const gitSuggestion = ctx.skipGit ? "" : suggestFromGitState(await getGitState(cwd, input))
  if (gitSuggestion) return gitSuggestion

  if (sessionId) {
    const next = await getNextIncompleteTask(sessionId, ctx)
    if (next) return next
  }

  return suggestFromEditedFiles(editedFiles)
}
