import { AsyncLocalStorage } from "node:async_hooks"
import { dirname, isAbsolute, resolve } from "node:path"
import { resolveShellCwd } from "../cwd.ts"
import { commitDidNotComplete, createdCommitSha } from "../github-hook-identity.ts"
import { resolveProjectRoot } from "../project-identity.ts"
import type { HookBase, JsonLike, PostToolHookInput } from "../schemas.ts"
import type { SessionBranchClaim, SessionBranchClaimStore } from "../session-branch-claims.ts"
import { editContinuationOutput, failedEditResponse } from "../session-edit-snapshot.ts"
import { canonicalClaimPathAsync } from "../session-file-claims.ts"
import { resolveSafeSessionId } from "../session-id.ts"
import {
  extractFileEditTargetPaths,
  getFileReadTargets,
  isCodeChangeTool,
  isShellTool,
  READ_TOOLS,
  SEARCH_TOOLS,
} from "../tool-matchers.ts"
import { resolveGitRepository } from "./git-checkout.ts"
import { checkCheckout, gitAt } from "./git-worktree-state.ts"
import { isJsonLikeRecord } from "./hook-json-helpers.ts"
import { LIVE_SESSION_WINDOW_MS, listLiveSessionIds } from "./session-file-ownership.ts"
import {
  type CodexExecCommand,
  extractCodexExecInvocations,
  type ParsedGitInvocationTokens,
  parseGitInvocationTokens,
  splitShellSegments,
} from "./shell-patterns.ts"

function explicitSession(input: HookBase): string | null {
  const inferred = input._inferredFields
  if (Array.isArray(inferred) && inferred.includes("session_id")) return null
  if (input.session_id === "unknown-session") return null
  return resolveSafeSessionId(input.session_id)
}

function checkoutIdentity(input: HookBase) {
  const sessionId = explicitSession(input)
  const inferred = input._inferredFields
  if (Array.isArray(inferred) && inferred.includes("cwd")) return null
  if (!sessionId || !input.cwd || !isAbsolute(input.cwd)) return null
  return { sessionId, sessionCwd: input.cwd }
}

async function branchClaims() {
  const { getIssueStore } = await import("../issue-store.ts")
  const store = getIssueStore()
  return store.isNoOp ? null : store.branchClaims
}

/** Associate a receipt only with a single unambiguous shell command. */
function shellCall(input: PostToolHookInput): CodexExecCommand | undefined {
  const name = input.tool_name ?? ""
  const tool = input.tool_input ?? {}
  const command = tool.command ?? tool.cmd
  if (isShellTool(name) && typeof command === "string") return { command }
  const code = tool.code ?? tool.input
  if (!["exec", "functions.exec"].includes(name) || typeof code !== "string") return
  const calls = extractCodexExecInvocations(code)
  return calls.length === 1 ? calls[0] : undefined
}

interface BranchWork {
  cwd: string
  git: ParsedGitInvocationTokens | null
  files: string[]
}

function fileWork(input: PostToolHookInput, cwd: string): BranchWork | null {
  const name = input.tool_name ?? ""
  const tool = input.tool_input ?? {}
  if (SEARCH_TOOLS.has(name)) {
    return {
      cwd: typeof tool.path === "string" ? resolve(cwd, tool.path) : cwd,
      git: null,
      files: [],
    }
  }
  if (!READ_TOOLS.has(name) && !isCodeChangeTool(name)) return null
  const files = isCodeChangeTool(name)
    ? extractFileEditTargetPaths(tool)
    : getFileReadTargets(name, tool)
  return files.length ? { cwd, git: null, files } : null
}

function branchWork(input: PostToolHookInput): BranchWork | null {
  const call = shellCall(input)
  const { cwd } = resolveShellCwd(input)
  if (!call) return fileWork(input, cwd)
  const segments = splitShellSegments(call.command)
  if (call.workdir === null || segments.length !== 1) return null
  return {
    cwd: resolve(cwd, call.workdir ?? "."),
    git: parseGitInvocationTokens(segments[0]!),
    files: getFileReadTargets(input.tool_name, input.tool_input),
  }
}

async function workCheckout({ cwd, git, files }: BranchWork): Promise<string | null> {
  if (git) {
    const target = await resolveGitRepository(git, cwd)
    return target && resolveProjectRoot(target)
  }
  if (!files.length) return resolveProjectRoot(cwd)
  const paths = await Promise.all(files.map((path) => canonicalClaimPathAsync(resolve(cwd, path))))
  const dirs = new Set(paths.map(dirname))
  const checkouts = new Set(await Promise.all([...dirs].map(resolveProjectRoot)))
  return checkouts.size === 1 ? [...checkouts][0]! : null
}

/** An intervening checkout (even away and back to the same SHA) changes the reflog action. */
async function readTip(checkout: string) {
  const [ref, entry] = await Promise.all([
    gitAt(checkout, "symbolic-ref", "--quiet", "HEAD"),
    gitAt(
      checkout,
      "--no-replace-objects",
      "reflog",
      "show",
      "-1",
      "--no-show-signature",
      "--format=%H%x00%P%x00%gs",
      "HEAD",
      "--"
    ),
  ])
  const [head, parent, action] = entry.split("\0")
  if (!ref.startsWith("refs/heads/") || !head || !parent || parent.includes(" ")) return null
  if (!action?.startsWith("commit: ") && !action?.startsWith("commit (amend): ")) return null
  return { branch: ref.trimEnd().slice("refs/heads/".length), head, parent }
}

function unsuccessfulResult(response: Record<string, JsonLike>): boolean {
  const code = response.exit_code ?? response.exitCode ?? response.code
  if (code !== undefined && code !== 0 && code !== "0") return true
  if (response.success === false || response.error || response.interrupted) return true
  return (
    typeof response.status === "string" &&
    !/^(?:ok|success|succeeded|completed)$/i.test(response.status)
  )
}

function completedWork(input: PostToolHookInput): boolean {
  const response = input.tool_response
  if (
    response == null ||
    response === false ||
    input.error ||
    failedEditResponse(input) ||
    editContinuationOutput(response)
  )
    return false
  if (typeof response === "string")
    return !/^(?:Process exited with code|Exit code:?) [1-9]\d*\b/im.test(response)
  return !(isJsonLikeRecord(response) && !Array.isArray(response) && unsuccessfulResult(response))
}

async function renewBranch(
  claims: SessionBranchClaimStore,
  sessionId: string,
  work: BranchWork
): Promise<void> {
  if (!claims.hasActiveLease(sessionId)) return
  const checkout = await workCheckout(work)
  if (!checkout) return
  const claim = claims.active(checkout)
  if (claim?.sessionId !== sessionId) return
  // Editing can make the tree dirty. Only Stop requires a clean checkout.
  const tip = await readTip(checkout)
  if (tip?.branch === claim.branch && tip.head === claim.head) claims.renew(claim)
}

async function recordBranchCommit(
  claims: SessionBranchClaimStore,
  owner: NonNullable<ReturnType<typeof checkoutIdentity>>,
  work: BranchWork,
  response: PostToolHookInput["tool_response"]
): Promise<void> {
  if (work.git?.args.some((arg) => ["--dry-run", "--help", "-h"].includes(arg))) return
  const sha = createdCommitSha(response)
  if (!sha || commitDidNotComplete(response)) return
  const checkout = await workCheckout(work)
  if (!checkout) return
  const tip = await readTip(checkout)
  if (tip?.head.startsWith(sha)) claims.recordCommit({ checkout, ...owner, ...tip })
}

/** Only a verified commit can acquire a lease. Other owner work can extend it in place. */
export async function recordBranchActivity(input: PostToolHookInput): Promise<void> {
  try {
    const owner = checkoutIdentity(input)
    if (!owner || !completedWork(input)) return
    const work = branchWork(input)
    if (!work) return
    const claims = await branchClaims()
    if (!claims) return
    if (work.git?.subcommand === "commit") {
      await recordBranchCommit(claims, owner, work, input.tool_response)
    } else {
      await renewBranch(claims, owner.sessionId, work)
    }
  } catch {
    // Missing Git or storage evidence leaves the ordinary Stop gates in force.
  }
}

export async function releaseSessionBranches(input: HookBase): Promise<void> {
  const sessionId = explicitSession(input)
  if (!sessionId) return
  const claims = await branchClaims()
  if (claims) claims.release(sessionId)
}

/** A peer tip cannot excuse earlier local commits by the observer or an unknown writer. */
async function coversOutgoingCommits(claim: SessionBranchClaim, defaultBranch: string) {
  const { checkout, branch, head, base } = claim
  const ref = `refs/heads/${branch}`
  const state = await gitAt(checkout, "for-each-ref", "--format=%(objectname)%00%(upstream)", ref)
  const [current, upstream] = state.trimEnd().split("\0")
  if (current !== head || upstream === undefined) return false
  if (upstream && !upstream.startsWith("refs/remotes/")) return false
  // Trunk is shared even after publication. Never compare it with itself.
  if (branch === defaultBranch) {
    if (!upstream) return false
    const pending = await gitAt(
      checkout,
      "--no-replace-objects",
      "rev-list",
      "-1",
      head,
      "--not",
      upstream,
      "--"
    )
    if (!pending) return false
  }
  await gitAt(
    checkout,
    "--no-replace-objects",
    "merge-base",
    "--is-ancestor",
    base,
    upstream || `refs/heads/${defaultBranch}`
  )
  return true
}

async function ownerIsActive({ sessionCwd, sessionId }: SessionBranchClaim): Promise<boolean> {
  if ((await listLiveSessionIds(sessionCwd)).includes(sessionId)) return true
  const { hasLiveCodexTranscript } = await import("../transcript-sessions-discovery.ts")
  return hasLiveCodexTranscript(sessionId, Date.now() - LIVE_SESSION_WINDOW_MS)
}

async function matchesLiveCheckout(claim: SessionBranchClaim): Promise<boolean> {
  const { checkout, head, branch } = claim
  const { getDefaultBranch } = await import("./git-utils.ts")
  if (!(await coversOutgoingCommits(claim, await getDefaultBranch(checkout)))) return false
  if (!(await ownerIsActive(claim))) return false
  if (await checkCheckout({ path: checkout, head }, true)) return false
  const tip = await readTip(checkout)
  return tip?.branch === branch && tip.head === head
}

async function lookupPeerBranch(cwd: string, sessionId: string): Promise<string | null> {
  try {
    const checkout = await resolveProjectRoot(cwd)
    const claims = await branchClaims()
    if (!claims) return null
    const claim = claims.active(checkout)
    if (!claim || claim.sessionId === sessionId) return null
    if (!(await matchesLiveCheckout(claim))) return null
    // A release or a new commit during the probes supersedes the original claim.
    const active = claims.active(checkout)
    return active?.sessionId === claim.sessionId && active.head === claim.head ? claim.branch : null
  } catch {
    return null
  }
}

// All inline Stop hooks share one local decision. Never accept a waiver in an agent payload.
export const stopBranchLookups = new AsyncLocalStorage<Map<string, Promise<string | null>>>()

export async function cleanPeerBranch(
  input: HookBase,
  status?: { branch: string; total: number } | null
): Promise<string | null> {
  if (status === null || (status && status.total !== 0)) return null
  const observer = checkoutIdentity(input)
  if (!observer) return null
  const { sessionCwd, sessionId } = observer
  const scope = stopBranchLookups.getStore()
  const key = JSON.stringify([sessionCwd, sessionId])
  const result = scope?.get(key) ?? lookupPeerBranch(sessionCwd, sessionId)
  scope?.set(key, result)
  const branch = await result
  return status && branch !== status.branch ? null : branch
}

export function peerBranchGuidance(branch: string): string {
  return `Another live session owns '${branch}'. You may stop and leave the checkout in place once your own work is complete. The owner handles delivery and branch changes.`
}
