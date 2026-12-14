import type { ToolHookInput } from "../src/schemas.ts"
import { comparableLocalBranchName } from "../src/utils/branch-reference.ts"
import { quotePosixShellArg } from "../src/utils/shell-patterns.ts"

export interface RepositoryWorkflowHookContext {
  command: string
  cwd: string
  toolName: string
  transcriptPath: string
}

export function parseAssistantContent(line: string): unknown[] | null {
  if (!line.trim()) return null
  try {
    const entry = JSON.parse(line) as Record<string, any>
    if (entry?.type !== "assistant") return null
    return Array.isArray(entry.message?.content) ? entry.message.content : null
  } catch {
    return null
  }
}

export function getRepositoryWorkflowHookContext(
  hookInput: ToolHookInput
): RepositoryWorkflowHookContext {
  return {
    command: String((hookInput.tool_input as Record<string, any>)?.command ?? "").normalize("NFKC"),
    cwd: hookInput.cwd ?? process.cwd(),
    toolName: hookInput.tool_name ?? "",
    transcriptPath: hookInput.transcript_path ?? "",
  }
}

/** Switch only to a confirmed local branch. Checking out origin/name would detach HEAD. */
export function localBranchStep(ref: string): string {
  const name = quotePosixShellArg(comparableLocalBranchName(ref))
  return (
    "Inspect `git status --short --branch` and `git worktree list`. Preserve local changes. " +
    `If ${name} is already checked out, use that checkout. If it exists locally and is free, run \`git switch --no-guess ${name}\`.`
  )
}

export const prCheckoutPrerequisites =
  "For an authorized open PR, use the applicable /pr-qa-and-merge, /pr-comments-address or /work-on-issue workflow before `gh pr checkout <number>`."

export function prHeadAlignmentSteps(ref: string): string[] {
  return [
    localBranchStep(ref),
    "For a remote-only PR head, verify the open PR with `gh pr list --state open`. In trunk mode, enter `swiz state set reviewing` only for actual review work. " +
      prCheckoutPrerequisites,
    "Verify `git branch --show-current`. State the verified target branch and integration base in an assistant message, correcting any stale declaration before retrying.",
  ]
}
