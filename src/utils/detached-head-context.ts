import { dirname, resolve } from "node:path"
import { resolveShellCwd } from "../cwd.ts"
import type { ToolHookInput } from "../schemas.ts"
import { extractFileEditTargetPaths, isCodeChangeTool, isShellTool } from "../tool-matchers.ts"
import { readWorktreeHead, resolveGitRepository, type WorktreeHead } from "./git-checkout.ts"
import { splitHeredocBodies } from "./shell-heredocs.ts"
import {
  type CodexExecCommand,
  extractCodexExecInvocations,
  extractCodexToolCalls,
  isReadOnlyInspectionCommand,
  type ParsedGitInvocationTokens,
  parseGitInvocationTokens,
  splitShellSegments,
} from "./shell-patterns.ts"

interface Target {
  cwd: string
  detaching: boolean
}

function requestsDetach({ subcommand, args }: ParsedGitInvocationTokens): boolean {
  if (!["checkout", "switch", "worktree"].includes(subcommand)) return false
  if (subcommand === "worktree" && args[0] !== "add") return false
  for (const arg of args) {
    if (arg === "--") break
    if (arg === "--detach" || /^-[qfd]*d[qfd]*$/.test(arg)) return true
  }
  // A plain checkout of a revision can detach without a flag. Exclude path and branch creation forms.
  return (
    subcommand === "checkout" &&
    args.length === 1 &&
    /^(?:[a-f0-9]{7,64}|HEAD[~^][~^0-9]*|refs\/tags\/.+)$/i.test(args[0]!)
  )
}

function toolCalls(input: ToolHookInput): { edit: boolean; shell: CodexExecCommand[] } {
  const name = input.tool_name ?? ""
  const tool = input.tool_input ?? {}
  const code = tool.code ?? tool.input
  if ((name === "exec" || name === "functions.exec") && typeof code === "string") {
    return {
      edit: extractCodexToolCalls(code).some(isCodeChangeTool),
      shell: extractCodexExecInvocations(code),
    }
  }
  const command = tool.command ?? tool.cmd
  return {
    edit: isCodeChangeTool(name),
    shell: isShellTool(name) && typeof command === "string" ? [{ command }] : [],
  }
}

function editTargets(input: ToolHookInput, cwd: string): Target[] {
  const files = extractFileEditTargetPaths(input.tool_input ?? {})
  const dirs = new Set(files.map((file) => dirname(resolve(cwd, file))))
  if (!dirs.size) dirs.add(cwd)
  return [...dirs].map((dir) => ({ cwd: dir, detaching: false }))
}

/** A worktree command acts on its path argument, even when the caller is on a branch. */
function linkedTarget(args: string[], cwd: string, before: boolean): Target | null {
  if (args[0] !== (before ? "remove" : "add")) return null
  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!
    if (["--reason", "-b", "-B"].includes(arg)) index++
    else if (!arg.startsWith("-")) return { cwd: resolve(cwd, arg), detaching: false }
  }
  return null
}

function listsRefs({ subcommand, args }: ParsedGitInvocationTokens): boolean {
  if (subcommand !== "branch" && subcommand !== "tag") return false
  return (
    args.length === 0 ||
    args.some((arg) =>
      /^(?:--(?:contains|points-at)(?:=|$)|--list$|--show-current$|-l$)/.test(arg)
    ) ||
    (subcommand === "branch" && args.every((arg) => /^-[arv]+$/.test(arg)))
  )
}

async function shellTarget(segment: string, cwd: string, before: boolean): Promise<Target | null> {
  if (!segment.trim() || isReadOnlyInspectionCommand(segment)) return null
  const invocation = parseGitInvocationTokens(segment)
  if (!invocation) return { cwd, detaching: false }
  if (listsRefs(invocation)) return null
  const target = invocation.globalArgs.some((arg) =>
    /^-C|^--(?:git-dir|work-tree)(?:=|$)/.test(arg)
  )
    ? await resolveGitRepository(invocation, cwd).catch(() => null)
    : cwd
  if (!target) return null
  const detaching = requestsDetach(invocation)
  if (invocation.subcommand === "worktree" && !(before && detaching)) {
    return linkedTarget(invocation.args, target, before)
  }
  return { cwd: target, detaching }
}

async function toolTargets(input: ToolHookInput, before: boolean): Promise<Target[]> {
  const { cwd } = resolveShellCwd(input)
  const { edit, shell } = toolCalls(input)
  const targets = edit ? editTargets(input, cwd) : []
  for (const { command, workdir } of shell) {
    if (workdir === null) continue
    const dir = resolve(cwd, workdir ?? ".")
    for (const segment of splitShellSegments(splitHeredocBodies(command).command)) {
      const target = await shellTarget(segment, dir, before)
      if (target) targets.push(target)
    }
  }
  return targets
}

function preservationAdvice(head: WorktreeHead, before: boolean, cwd: string): string {
  const sha = head.commit?.slice(0, 12)
  const where = head.workTree === cwd ? "" : ` in ${JSON.stringify(head.workTree)}`
  const location = `Detached HEAD at ${sha}${where}.`
  if (head.operation) {
    return `${location} A ${head.operation} is in progress. Check \`git status\` and finish that operation before starting unrelated work. Leave the checkout in place.`
  }
  const advice = before
    ? "New commits won't advance a branch. Before moving HEAD, preserve needed commits on a branch or tag."
    : `Check \`git branch -a --contains HEAD\`. If needed, keep this commit on a permitted branch or local tag (\`git tag rescue-${sha} ${sha}\`).`
  return `${location} ${advice} Check \`git status --short --branch\` and separately save your staged, unstaged and untracked changes. Leave peer files untouched.`
}

/** Inspect actual worktrees on both sides of a call, including immediately after a detached commit. */
export async function detachedHeadToolContext(
  input: ToolHookInput,
  before: boolean
): Promise<string> {
  if (!input.cwd?.trim()) return ""
  const messages = new Set<string>()
  for (const { cwd, detaching } of await toolTargets(input, before)) {
    const head = await readWorktreeHead(cwd)
    if (head?.commit) messages.add(preservationAdvice(head, before, input.cwd))
    else if (before && head && detaching) {
      messages.add(
        "This command can leave a detached HEAD. Check `git status --short --branch` and preserve local changes first. For inspection, prefer `git show <revision>`. Use a branch for new work."
      )
    }
  }
  return [...messages].join("\n")
}
