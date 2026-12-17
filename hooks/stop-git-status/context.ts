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
  excludeGitStatusPaths,
  getDefaultBranch,
  getGitStatusV2,
  getUnpushedCommitSummaries,
} from "../../src/utils/git-utils.ts"
import { cleanPeerBranch } from "../../src/utils/session-branch-ownership.ts"
import {
  appendSessionFileOwnershipContext,
  hasOnlyPeerOwnedChanges,
  resolveSessionFileOwnershipResult,
  type SessionFileOwnership,
  type SessionFileOwnershipResult,
  sessionChangeCount,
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

async function buildStopGitSummary(
  cwd: string,
  ownership: SessionFileOwnership,
  gitStatus: GitStatus,
  upstream: string,
  options: {
    effective: Awaited<ReturnType<typeof resolveEffectiveSettings>>
    peerOnlyChanges: boolean
    peerOwnedChanges: boolean
  }
): Promise<string> {
  const { effective, peerOnlyChanges, peerOwnedChanges } = options
  const commitCount = peerOwnedChanges ? 0 : ownership.editedByUs.length
  const constructiveSummary = branchRecoveryAdvice(
    gitStatus.branch,
    effective,
    gitStatus.total > 0 || gitStatus.ahead > 0
  )
    ? ""
    : buildConstructiveGitSummary({ ...gitStatus, total: commitCount }, upstream)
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
      sessionChangeCount: peerOwnedChanges ? sessionChangeCount(ownership) : commitCount,
    },
    unpushedCommitSummaries
  )
  gitLine = appendSessionFileOwnershipContext(gitLine, ownership)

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

function hasPeerOwnedChanges(files: string[], ownership: SessionFileOwnershipResult): boolean {
  return ownership.known && files.some((file) => ownership.ownership.editedByOthers.includes(file))
}

/** Keep branch checks on the actual checkout and scope commit advice to the session. */
async function resolveStopSnapshot(input: StopHookInput, cwd: string) {
  const byPath = new Map<string, string>()
  const [snapshot, remoteUrl] = await Promise.all([
    getGitStatusV2(cwd, byPath),
    git(["remote", "get-url", "origin"], cwd),
  ])

  if (!gitStatusWarrantsStopHook(snapshot)) return null
  if (await cleanPeerBranch(input, snapshot)) return null

  // Use one snapshot for the summary, commit path list and next action. An
  // explicit correction does not create a peer hold or clear remote work.
  const ownership = await resolveSessionFileOwnershipResult(
    cwd,
    input.session_id,
    snapshot.lines,
    Date.now(),
    input.transcript_path
  )
  const gitStatus = ownership.known
    ? excludeGitStatusPaths(snapshot, byPath, ownership.ownership.disowned)
    : snapshot
  if (!gitStatusWarrantsStopHook(gitStatus)) return null
  return { gitStatus, ownership, remoteUrl }
}

/** Resolve git context and collaboration settings only for actionable work. */
export async function resolveGitContext(input: StopHookInput): Promise<GitContext | null> {
  const cwd = input.cwd
  if (!cwd?.trim()) return null
  if (!(await isGitRepoForHookPayload(input, cwd))) return null
  const snapshot = await resolveStopSnapshot(input, cwd)
  if (!snapshot) return null
  const { gitStatus, ownership, remoteUrl } = snapshot
  const effective = await resolveEffectiveSettings(input, cwd)
  const { branch } = gitStatus
  const defaultBranch = await getDefaultBranch(cwd)
  const trunkMode = effective.trunkMode
  const upstream = gitStatus.upstream ?? `origin/${branch}`
  const peerOnlyChanges = hasOnlyPeerOwnedChanges(gitStatus.lines, ownership)
  const peerOwnedChanges = hasPeerOwnedChanges(gitStatus.lines, ownership)
  const hasUncommitted = gitStatus.total > 0 && !peerOwnedChanges
  const attribution = ownership.known
    ? ownership.ownership
    : { editedByUs: [], editedByOthers: [], unattributed: [...gitStatus.lines] }
  const summary = await buildStopGitSummary(cwd, attribution, gitStatus, upstream, {
    effective: { ...effective, defaultBranch },
    peerOnlyChanges,
    peerOwnedChanges,
  })

  return {
    cwd,
    sessionId: input.session_id,
    gitStatus,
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
