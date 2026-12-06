import { basename, isAbsolute, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import {
  attributableShellCall,
  attributableShellPoll,
  shellResultReceipt,
} from "./guardian-review.ts"
import { canonicalizePath } from "./project-identity.ts"
import { isValidBranchReference } from "./utils/branch-reference.ts"
import { readJsonlTailText, splitJsonlLines, tryParseJsonLine } from "./utils/jsonl.ts"
import {
  parseGitInvocationTokens,
  quotePosixShellArg,
  splitShellSegments,
  tokenizeShellSegment,
} from "./utils/shell-patterns.ts"
import { getAbsoluteCommonGitDir } from "./worktree-preservation.ts"

const DELETE_FLAG = /^-[qvfrdD]*[dD][qvfrdD]*$/
const REF_WRITE = /\b(?:cannot|could not|unable to|failed to)\b/i
const REF_PATH =
  /(?:^|[/'"\s])(?:packed-refs(?:\.lock)?\b|reftable\/tables\.list\b|refs\/(?:heads|remotes)\/[^\s'"\n]+)/i
const PERMISSION =
  /\b(?:EACCES|EPERM|EROFS|permission denied|operation not permitted|read-only file\s*system)\b/i

function branchArguments(args: string[]) {
  const options: string[] = []
  const names: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--") {
      names.push(...args.slice(i + 1))
      break
    }
    if (arg.startsWith("-")) {
      options.push(arg)
      if (["--format", "--sort", "--points-at"].includes(arg)) i++
    } else names.push(arg)
  }
  return { options, names }
}

/** A null result is another branch operation. An empty array has no proven literal targets. */
export function branchDeletionRefs(args: string[]): string[] | null {
  const { options, names } = branchArguments(args)
  if (!options.some((arg) => arg === "--delete" || DELETE_FLAG.test(arg))) return null
  const remote = options.some((arg) => arg === "--remotes" || /^-[qvfrdD]*r[qvfrdD]*$/.test(arg))
  const namespace = remote ? "refs/remotes/" : "refs/heads/"
  return names
    .filter((name) => isValidBranchReference(name) && !/[$`{}]/.test(name))
    .map((name) => namespace + name)
}

interface Deletion {
  cwd: string
  refs: string[]
}

function literalDirectory(path: string | undefined, cwd: string | undefined): string | undefined {
  if (path === undefined || /[$`~]/.test(path)) return undefined
  return isAbsolute(path) ? path : cwd && resolve(cwd, path)
}

function gitDirectory(args: string[], cwd: string | undefined): string | undefined {
  let gitDir: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "-C") cwd = literalDirectory(args[++i], cwd)
    else if (arg === "--git-dir") gitDir = args[++i]
    else if (arg.startsWith("--git-dir=")) gitDir = arg.slice("--git-dir=".length)
    else if (arg === "-c" || arg === "--work-tree") i++
    else if (!["--no-pager", "--no-optional-locks"].includes(arg)) return undefined
  }
  return gitDir === undefined ? cwd : literalDirectory(gitDir, cwd)
}

function deletionIn(segment: string, cwd: string | undefined): Deletion | null {
  const git = parseGitInvocationTokens(segment)
  if (git?.subcommand !== "branch") return null
  const refs = branchDeletionRefs(git.args)
  const dir = gitDirectory(git.globalArgs, cwd)
  return refs?.length && dir && isAbsolute(dir) ? { cwd: canonicalizePath(dir), refs } : null
}

function singleDeletion(command: string, cwd: string | undefined): Deletion | null {
  const segments = splitShellSegments(command)
  return segments.length === 1 ? deletionIn(segments[0]!, cwd) : null
}

function requestedDeletions(command: string, cwd: string | undefined): Deletion[] {
  const requests: Deletion[] = []
  for (const segment of splitShellSegments(command)) {
    const deletion = deletionIn(segment, cwd)
    if (deletion) requests.push(deletion)
    else if (!parseGitInvocationTokens(segment)) {
      const [program, path] = tokenizeShellSegment(segment)
      cwd = program === "cd" ? literalDirectory(path, cwd) : undefined
    }
  }
  return requests
}

function refPermissionFailure(output: string): boolean {
  return Bun.stripANSI(output)
    .split("\n")
    .some(
      (line) =>
        /^(?:error|fatal):/i.test(line) &&
        REF_WRITE.test(line) &&
        REF_PATH.test(line) &&
        PERMISSION.test(line)
    )
}

const commandReceipt = z.object({
  type: z.literal("event_msg"),
  payload: z.object({
    type: z.literal("item_completed"),
    thread_id: z.string(),
    item: z.object({
      type: z.literal("CommandExecution"),
      command: z.array(z.string()),
      cwd: z.string(),
      status: z.enum(["completed", "failed"]),
      exit_code: z.int().nonnegative(),
      aggregated_output: z.string(),
    }),
  }),
})

const scopeRecord = z.object({
  type: z.enum(["session_meta", "turn_context"]),
  payload: z.object({ id: z.string().optional(), cwd: z.string().optional() }),
})

interface Outcome extends Deletion {
  denied: boolean
}

function outcome(deletion: Deletion | null, exitCode: number, refError: boolean): Outcome | null {
  if (!deletion || (exitCode !== 0 && !refError)) return null
  return { ...deletion, denied: exitCode !== 0 }
}

function commandFromArgv(argv: string[]): string | undefined {
  const [program = "", flag = "", script] = argv
  const name = basename(program)
  if (name === "git") return ["git", ...argv.slice(1)].map(quotePosixShellArg).join(" ")
  if (argv.length === 3 && ["sh", "bash", "zsh"].includes(name) && /^-[a-z]*c$/.test(flag))
    return script
  return undefined
}

function nativeOutcome(line: string, session: string): Outcome | null {
  const event = commandReceipt.safeParse(tryParseJsonLine(line))
  if (!event.success || event.data.payload.thread_id !== session) return null
  const { command, cwd, exit_code, aggregated_output } = event.data.payload.item
  const script = commandFromArgv(command)
  if (!script) return null
  try {
    const path = cwd.startsWith("file:") ? fileURLToPath(cwd) : cwd
    return outcome(singleDeletion(script, path), exit_code, refPermissionFailure(aggregated_output))
  } catch {
    return null
  }
}

interface SessionScope {
  sameSession: boolean
  cwd?: string
}

function updateScope(line: string, scope: SessionScope, session: string): void {
  if (!/"session_meta"|"turn_context"/.test(line)) return
  const entry = scopeRecord.safeParse(tryParseJsonLine(line))
  if (!entry.success) return
  if (entry.data.type === "session_meta") scope.sameSession = entry.data.payload.id === session
  scope.cwd = entry.data.payload.cwd
}

interface Attempt {
  deletion: Deletion
  refError: boolean
  process?: number
}

interface PendingAttempts {
  calls: Map<string, Attempt>
  processes: Map<number, Attempt>
}

function trackToolCall(line: string, pending: PendingAttempts, cwd?: string): void {
  if (line.includes("branch")) {
    const call = attributableShellCall(line)
    const deletion = call && singleDeletion(call.command, call.cwd ?? cwd)
    if (call && deletion) pending.calls.set(call.id, { deletion, refError: false })
  }
  if (line.includes("write_stdin")) {
    const poll = attributableShellPoll(line)
    const attempt = poll && pending.processes.get(poll.process)
    if (poll && attempt) pending.calls.set(poll.id, attempt)
  }
}

function toolOutcome(line: string, pending: PendingAttempts, cwd?: string): Outcome | null {
  if (/"custom_tool_call"|"function_call"/.test(line)) trackToolCall(line, pending, cwd)
  if (!pending.calls.size || !/"custom_tool_call_output"|"function_call_output"/.test(line))
    return null
  const result = shellResultReceipt(line, pending.calls)
  if (!result) return null
  const attempt = pending.calls.get(result.id)!
  pending.calls.delete(result.id)
  attempt.refError ||= refPermissionFailure(result.output)
  if (result.exitCode === undefined) {
    if (result.process !== undefined) {
      attempt.process = result.process
      pending.processes.set(result.process, attempt)
    }
    return null
  }
  if (attempt.process !== undefined) pending.processes.delete(attempt.process)
  return outcome(attempt.deletion, result.exitCode, attempt.refError)
}

function deletionOutcomes(lines: string[], session: string): Outcome[] {
  const outcomes: Outcome[] = []
  const pending: PendingAttempts = { calls: new Map(), processes: new Map() }
  const scope: SessionScope = { sameSession: true }
  for (const line of lines) {
    updateScope(line, scope, session)
    if (!scope.sameSession) continue
    const found =
      line.includes('"CommandExecution"') && line.includes("branch")
        ? nativeOutcome(line, session)
        : toolOutcome(line, pending, scope.cwd)
    if (found) outcomes.push(found)
  }
  return outcomes
}

/** Only completed deletions change the decision. A readback or a previous hook denial leaves it intact. */
function pendingDenial(
  current: Deletion,
  outcomes: Outcome[],
  sameStore: (cwd: string) => boolean
): string | undefined {
  const unresolved = new Set(current.refs)
  for (let i = outcomes.length - 1; i >= 0; i--) {
    const past = outcomes[i]!
    if (!sameStore(past.cwd)) continue
    for (const ref of past.refs) {
      if (!unresolved.delete(ref)) continue
      if (past.denied) return ref
    }
  }
  return undefined
}

async function denialInStore(current: Deletion, outcomes: Outcome[]): Promise<string | undefined> {
  const relevant = outcomes.filter((past) => past.refs.some((ref) => current.refs.includes(ref)))
  const otherDirs = new Set(relevant.map((past) => past.cwd))
  otherDirs.delete(current.cwd)
  const here = pendingDenial(current, relevant, (dir) => dir === current.cwd)
  if (!otherDirs.size) return here
  const store = await getAbsoluteCommonGitDir(current.cwd)
  if (!store) return here
  const matching = new Set([current.cwd])
  await Promise.all(
    [...otherDirs].map(async (dir) => {
      const otherStore = await getAbsoluteCommonGitDir(dir)
      if (otherStore && canonicalizePath(otherStore) === canonicalizePath(store)) matching.add(dir)
    })
  )
  return pendingDenial(current, relevant, (dir) => matching.has(dir))
}

/** Read terminal receipts across compaction only for commands that would delete a named ref. */
export async function blockedBranchDeletion(
  command: string,
  cwd?: string,
  path?: string,
  session?: string
): Promise<string | undefined> {
  if (!path || !session || !command.includes("branch")) return undefined
  const requests = requestedDeletions(command, cwd)
  if (!requests.length) return undefined
  let outcomes: Outcome[] = []
  await readJsonlTailText(path, {
    isEnough(text, meta) {
      outcomes = deletionOutcomes(splitJsonlLines(text), session)
      if (!meta.reachedStart && !path.endsWith(`${session}.jsonl`)) return false
      return requests.some(
        (current) =>
          outcomes.every((past) => past.cwd === current.cwd) &&
          pendingDenial(current, outcomes, () => true)
      )
    },
  })
  for (const request of requests) {
    const blocked = await denialInStore(request, outcomes)
    if (blocked) return blocked
  }
  return undefined
}
