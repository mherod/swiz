/**
 * Context resolution for stop-git-status validator.
 *
 * Loads git state, collaboration settings, and determines scope.
 * Returns null (fail-open) if prerequisites not met.
 */

import { git } from "../../src/git-helpers.ts"
import { isGitRepoForHookPayload } from "../../src/repository-capability.ts"
import type { StopHookInput } from "../../src/schemas.ts"
import {
  type CollaborationMode,
  getEffectiveSwizSettings,
  readProjectSettings,
  readSwizSettings,
} from "../../src/settings.ts"
import {
  branchRecoveryAdvice,
  buildConstructiveGitSummary,
  buildGitContextLine,
} from "../../src/utils/git-context-messages.ts"
import {
  getDefaultBranch,
  getGitStatusV2,
  getUnpushedCommitSummaries,
} from "../../src/utils/git-utils.ts"
import { cleanPeerBranch } from "../../src/utils/session-branch-ownership.ts"
import { applyDisowns, readDisownedPaths } from "../../src/utils/session-file-disowns.ts"
import {
  appendSessionFileOwnershipContext,
  hasOnlyPeerOwnedChanges,
  resolveSessionFileOwnershipResult,
  type SessionFileOwnership,
  type SessionFileOwnershipResult,
} from "../../src/utils/session-file-ownership.ts"
import type { GitContext, GitStatus } from "./types.ts"

/**
 * Resolve effective collaboration and cooldown settings.
 */
async function resolveEffectiveSettings(
  input: { _effectiveSettings?: Record<string, any>; session_id?: string },
  cwd: string
): Promise<{
  collaborationMode: CollaborationMode
  pushCooldownMinutes: number
  projectSettings: Awaited<ReturnType<typeof readProjectSettings>>
  strictNoDirectMain: boolean
  trunkMode: boolean
  defaultBranch?: string
}> {
  const projectSettings = await readProjectSettings(cwd)
  if (input._effectiveSettings && typeof input._effectiveSettings.collaborationMode === "string") {
    const injected = input._effectiveSettings as {
      collaborationMode: CollaborationMode
      pushCooldownMinutes?: number
      strictNoDirectMain?: boolean
      trunkMode?: boolean
    }
    return {
      collaborationMode: injected.collaborationMode,
      pushCooldownMinutes: injected.pushCooldownMinutes ?? 0,
      projectSettings,
      strictNoDirectMain:
        injected.strictNoDirectMain ?? projectSettings?.strictNoDirectMain === true,
      trunkMode: injected.trunkMode ?? projectSettings?.trunkMode === true,
      defaultBranch: projectSettings?.defaultBranch,
    }
  }
  const settings = await readSwizSettings()
  const full = getEffectiveSwizSettings(settings, input.session_id, projectSettings)
  return {
    collaborationMode: full.collaborationMode,
    pushCooldownMinutes: full.pushCooldownMinutes,
    projectSettings,
    strictNoDirectMain: full.strictNoDirectMain,
    trunkMode: full.trunkMode,
    defaultBranch: projectSettings?.defaultBranch,
  }
}

async function getVisibleUnpushedCommitSummaries(
  cwd: string,
  gitStatus: GitStatus
): Promise<string[]> {
  if (gitStatus.ahead <= 0) return []
  try {
    return await getUnpushedCommitSummaries(cwd)
  } catch {
    return []
  }
}

function appendUncommittedFileContext(
  gitLine: string,
  ownership: SessionFileOwnership | null
): string {
  if (!ownership) return gitLine
  return appendSessionFileOwnershipContext(gitLine, ownership)
}

async function buildStopGitSummary(
  cwd: string,
  ownership: SessionFileOwnership | null,
  gitStatus: GitStatus,
  upstream: string,
  options: {
    effective: Awaited<ReturnType<typeof resolveEffectiveSettings>>
    peerOnlyChanges: boolean
    peerOwnedChanges: boolean
  }
): Promise<string> {
  const { effective, peerOnlyChanges, peerOwnedChanges } = options
  const constructiveSummary = branchRecoveryAdvice(
    gitStatus.branch,
    effective,
    gitStatus.total > 0 || gitStatus.ahead > 0
  )
    ? ""
    : buildConstructiveGitSummary(
        peerOwnedChanges ? { ...gitStatus, total: 0 } : gitStatus,
        upstream
      )
  const unpushedCommitSummaries = await getVisibleUnpushedCommitSummaries(cwd, gitStatus)
  let gitLine = buildGitContextLine(
    gitStatus,
    {
      collaborationMode: effective.collaborationMode,
      trunkMode: effective.trunkMode,
      strictNoDirectMain: effective.strictNoDirectMain,
      defaultBranch: effective.defaultBranch,
      peerOnlyChanges,
      peerOwnedChanges,
    },
    unpushedCommitSummaries
  )
  gitLine = appendUncommittedFileContext(gitLine, ownership)

  return [constructiveSummary, "Git context:", gitLine].filter(Boolean).join("\n\n")
}

/**
 * Determine if git status warrants stop hook evaluation.
 */
function gitStatusWarrantsStopHook(gitStatus: GitStatus | null): gitStatus is GitStatus {
  if (!gitStatus) return false
  const { total, ahead, behind } = gitStatus
  if (total > 0) return true
  return ahead > 0 || behind > 0 || gitStatus.upstreamGone
}

/** Files this session explicitly disowned are left for their owner, like a peer's files. */
async function withTranscriptDisowns(
  result: SessionFileOwnershipResult,
  input: StopHookInput,
  cwd: string
): Promise<SessionFileOwnershipResult> {
  if (!result.known) return result
  const disowned = await readDisownedPaths(input.transcript_path, cwd)
  if (disowned.size === 0) return result
  const gitRoot = (await git(["rev-parse", "--show-toplevel"], cwd)).trim()
  if (!gitRoot) return result
  const ownership = await applyDisowns(result.ownership, {
    gitRoot,
    disowned,
    expandDirectory: async (dir) =>
      (await git(["ls-files", "--others", "--exclude-standard", "-z", "--", dir], gitRoot))
        .split("\0")
        .filter(Boolean),
  })
  return { known: true, ownership }
}

function hasPeerOwnedChanges(files: string[], ownership: SessionFileOwnershipResult): boolean {
  return ownership.known && files.some((file) => ownership.ownership.editedByOthers.includes(file))
}

/**
 * Resolve git context and collaboration settings.
 * Returns null (fail-open) if not a git repo or if status doesn't warrant checking.
 */
export async function resolveGitContext(input: StopHookInput): Promise<GitContext | null> {
  const cwd = input.cwd
  if (!cwd?.trim()) return null
  if (!(await isGitRepoForHookPayload(input, cwd))) return null

  const effective = await resolveEffectiveSettings(input, cwd)

  const [gitStatus, remoteUrl] = await Promise.all([
    getGitStatusV2(cwd),
    git(["remote", "get-url", "origin"], cwd),
  ])

  if (!gitStatusWarrantsStopHook(gitStatus)) return null
  if (await cleanPeerBranch(input, gitStatus)) return null

  const { branch } = gitStatus
  const defaultBranch = await getDefaultBranch(cwd)
  const trunkMode = effective.trunkMode
  const upstream = gitStatus.upstream ?? `origin/${branch}`
  // Resolved once here so both the prose summary and the action plan see the
  // same ownership snapshot — the plan previously ignored it (issue #841).
  const ownership = await withTranscriptDisowns(
    await resolveSessionFileOwnershipResult(cwd, input.session_id, gitStatus.lines),
    input,
    cwd
  )
  const peerOnlyChanges = hasOnlyPeerOwnedChanges(gitStatus.lines, ownership)
  const peerOwnedChanges = hasPeerOwnedChanges(gitStatus.lines, ownership)
  const hasUncommitted = gitStatus.total > 0 && !peerOwnedChanges
  const attribution = ownership.known
    ? ownership.ownership
    : { editedByUs: [], editedByOthers: [], unattributed: [...gitStatus.lines] }
  const summary = await buildStopGitSummary(
    cwd,
    gitStatus.total > 0 ? attribution : null,
    gitStatus as GitStatus,
    upstream,
    { effective: { ...effective, defaultBranch }, peerOnlyChanges, peerOwnedChanges }
  )

  return {
    cwd,
    sessionId: input.session_id,
    gitStatus: gitStatus as GitStatus,
    summary,
    hasUncommitted,
    hasRemote: !!remoteUrl,
    upstream,
    collabMode: effective.collaborationMode,
    pushCooldownMinutes: effective.pushCooldownMinutes,
    defaultBranch,
    trunkMode,
    strictNoDirectMain: effective.strictNoDirectMain,
    ownership,
  }
}
