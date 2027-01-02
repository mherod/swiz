import { relative, resolve } from "node:path"
import { resolveSessionEditPath, sessionEditProjectKeys } from "../session-edit-identity.ts"
import {
  canonicalClaimPath,
  fileClaimIdentity,
  fileClaimProjectKey,
  indexFileClaims,
  type SessionFileClaim,
} from "../session-file-claims.ts"
import { buildConcurrentWorkGuidance } from "./concurrent-work-guidance.ts"
import { applyDisowns, fileRevisionTime, readDisownedPaths } from "./session-file-disowns.ts"

export interface SessionFileEdit {
  file_path: string
  updated_at?: number
}

export interface SessionFileOwnership {
  editedByUs: string[]
  editedByOthers: string[]
  unattributed: string[]
  /** Pre-existing edits explicitly excluded by this session, without a peer claim. */
  disowned?: string[]
}

export interface UnknownOwnership {
  known: false
  reason:
    | "missing-cwd"
    | "missing-session"
    | "missing-project"
    | "git-status-unavailable"
    | "git-root-unavailable"
    | "store-unavailable"
    | "query-failed"
}

export type SessionFileOwnershipResult =
  { known: true; ownership: SessionFileOwnership } | UnknownOwnership

export type PeerHeldFilesResult = { known: true; files: string[] } | UnknownOwnership

/** Only complete positive peer coverage can exempt dirty files from this session's gate. */
export function hasOnlyPeerOwnedChanges(
  files: readonly string[],
  result: SessionFileOwnershipResult
): boolean {
  if (!result.known || files.length === 0) return false
  const { editedByUs, editedByOthers, unattributed } = result.ownership
  if (editedByUs.length > 0 || unattributed.length > 0) return false
  const peers = new Set(editedByOthers)
  return files.every((file) => peers.has(file))
}

function hasIdentity(value: string | undefined): value is string {
  return !!value?.trim()
}

interface ClassifySessionFilesOptions {
  cwd: string
  gitRoot: string
  files: readonly string[]
  ownEdits: readonly SessionFileEdit[]
  otherEdits: readonly SessionFileEdit[]
}

interface ClassifiedFiles extends SessionFileOwnership {
  /** Dirty paths with a newer revision, keyed as Git reported them and valued by canonical path. */
  newerRevisions?: Map<string, string>
}

function normalizedEditTimes(
  gitRoot: string,
  cwd: string,
  edits: readonly SessionFileEdit[]
): Map<string, number> {
  const editTimes = new Map<string, number>()
  const canonicalRoot = canonicalClaimPath(gitRoot)
  for (const edit of edits) {
    const path = resolveSessionEditPath(gitRoot, resolve(cwd, edit.file_path))
    if (!path) continue
    const filePath = relative(canonicalRoot, path)
    const updatedAt = edit.updated_at ?? 0
    editTimes.set(filePath, Math.max(editTimes.get(filePath) ?? 0, updatedAt))
  }
  return editTimes
}

/** A missing timestamp or a millisecond tie is insufficient to supersede an edit. */
function changedSinceEdit(path: string, editedAt: number): boolean {
  return editedAt > 0 && (fileRevisionTime(path) ?? 0) > editedAt
}

/**
 * Classify dirty files using positive ownership evidence only.
 *
 * Absence from the current session's edit log does not prove another session
 * owns a file: tool integrations can bypass that log. Such files remain
 * unattributed unless another live session has a matching edit record.
 */
export function classifySessionFileOwnership({
  cwd,
  gitRoot,
  files,
  ownEdits,
  otherEdits,
}: ClassifySessionFilesOptions): ClassifiedFiles {
  const ownEditTimes = normalizedEditTimes(gitRoot, cwd, ownEdits)
  const otherEditTimes = normalizedEditTimes(gitRoot, cwd, otherEdits)
  const ownership: ClassifiedFiles = {
    editedByUs: [],
    editedByOthers: [],
    unattributed: [],
  }

  const root = canonicalClaimPath(gitRoot)
  for (const file of files) {
    const path = canonicalClaimPath(resolve(gitRoot, file))
    const normalizedFile = relative(root, path)
    const ownEditAt = ownEditTimes.get(normalizedFile)
    const otherEditAt = otherEditTimes.get(normalizedFile)
    if (otherEditAt !== undefined && (ownEditAt === undefined || otherEditAt > ownEditAt)) {
      ownership.editedByOthers.push(file)
    } else if (ownEditAt !== undefined && !changedSinceEdit(path, ownEditAt)) {
      ownership.editedByUs.push(file)
    } else {
      ownership.unattributed.push(file)
      if (ownEditAt !== undefined) {
        ownership.newerRevisions ??= new Map()
        ownership.newerRevisions.set(file, path)
      }
    }
  }

  return ownership
}

/** Use the same transcript and file list for prompt and post-tool Git advice. */
export async function resolveGitContextOwnership(
  cwd: string,
  input: { session_id?: string; transcript_path?: string },
  status: { total: number; lines: string[] }
): Promise<SessionFileOwnership | undefined> {
  if (!status.total || !status.lines?.length) return undefined
  return resolveSessionFileOwnership(
    cwd,
    input.session_id,
    status.lines,
    Date.now(),
    input.transcript_path
  )
}

export async function resolveSessionFileOwnership(
  cwd: string,
  sessionId: string | undefined,
  files: readonly string[],
  nowMs = Date.now(),
  transcriptPath?: string
): Promise<SessionFileOwnership> {
  const result = await resolveSessionFileOwnershipResult(
    cwd,
    sessionId,
    files,
    nowMs,
    transcriptPath
  )
  return result.known
    ? result.ownership
    : { editedByUs: [], editedByOthers: [], unattributed: [...files] }
}

function classifyWithClaims(
  options: ClassifySessionFilesOptions,
  claims: SessionFileClaim[],
  sessionId: string
): ClassifiedFiles {
  if (claims.length === 0) return classifySessionFileOwnership(options)
  const active = indexFileClaims(claims)
  const claimFor = (file: string) => {
    const group = active.get(fileClaimIdentity(resolve(options.gitRoot, file)))
    if (group && new Set(group.map((claim) => claim.session_id)).size > 1) {
      throw new Error("Conflicting legacy reservations leave file ownership ambiguous")
    }
    return group?.[0]
  }
  const unclaimed = options.files.filter((file) => !claimFor(file))
  const ownership = classifySessionFileOwnership({ ...options, files: unclaimed })
  for (const file of options.files) {
    const claim = claimFor(file)
    if (claim)
      ownership[claim.session_id === sessionId ? "editedByUs" : "editedByOthers"].push(file)
  }
  return ownership
}

/**
 * Only an unaccounted-for file can inherit ownership from the sole live session, and only if it
 * changed after that session began (#1037).
 */
async function resolveUnattributed(
  { newerRevisions, ...ownership }: ClassifiedFiles,
  options: {
    cwd: string
    gitRoot: string
    sessionId: string
    nowMs: number
    transcriptPath?: string
    versions: ReadonlyMap<string, string>
  }
): Promise<SessionFileOwnership> {
  const { cwd, gitRoot, sessionId, nowMs, transcriptPath, versions } = options
  const hasDisown = (file: string) =>
    versions.size > 0 && versions.has(canonicalClaimPath(resolve(gitRoot, file)))
  const needsHistory = ownership.unattributed.some((file) => !hasDisown(file))
  const disowned = needsHistory
    ? await readDisownedPaths(transcriptPath, cwd, sessionId, new Set(newerRevisions?.values()))
    : new Set<string>()
  const corrected = await applyDisowns(ownership, { gitRoot, versions, disowned })
  // A peer may have no visible transcript. Their dirty files rule out sole-writer inference.
  if (corrected.editedByOthers.length) return corrected
  // A rewrite after our last edit or disown needs fresh evidence of who made it.
  const inheritable = corrected.unattributed.filter(
    (file) => !newerRevisions?.has(file) && !hasDisown(file)
  )
  if (!inheritable.length || !isSoleLiveSession(sessionId, await listLiveSessionIds(cwd, nowMs))) {
    return corrected
  }
  const { changedBeforeSession } = await import("./session-start-changes.ts")
  const earlier = await changedBeforeSession(gitRoot, inheritable, transcriptPath)
  const inherited = new Set(inheritable.filter((file) => !earlier.has(file)))
  return {
    ...corrected,
    editedByUs: [...corrected.editedByUs, ...inherited],
    unattributed: corrected.unattributed.filter((file) => !inherited.has(file)),
  }
}

/** Preserve query certainty separately from file attribution. */
export async function resolveSessionFileOwnershipResult(
  cwd: string | undefined,
  sessionId: string | undefined,
  files: readonly string[],
  nowMs = Date.now(),
  transcriptPath?: string
): Promise<SessionFileOwnershipResult> {
  if (!hasIdentity(cwd)) return { known: false, reason: "missing-cwd" }
  if (!hasIdentity(sessionId)) return { known: false, reason: "missing-session" }

  try {
    const projectKeys = sessionEditProjectKeys(cwd)
    if (files.length === 0) {
      return { known: true, ownership: { editedByUs: [], editedByOthers: [], unattributed: [] } }
    }
    const [{ getIssueStore, getIssueStoreReader }, { git }] = await Promise.all([
      import("../issue-store.ts"),
      import("../git-helpers.ts"),
    ])
    const store = getIssueStore()
    if (store.isNoOp) return { known: false, reason: "store-unavailable" }

    const ownEdits = (
      await Promise.all(
        projectKeys.map((key) =>
          getIssueStoreReader().listSessionEdits<SessionFileEdit>(key, sessionId)
        )
      )
    ).flat()
    const otherEdits = projectKeys.flatMap((key) =>
      store.listOtherSessionEdits(key, sessionId, nowMs - CONCURRENT_EDIT_WINDOW_MS)
    )
    const gitRoot = (await git(["rev-parse", "--show-toplevel"], cwd)).trim()
    if (!gitRoot) return { known: false, reason: "git-root-unavailable" }

    const projectKey = fileClaimProjectKey(cwd)
    const ownership = classifyWithClaims(
      { cwd, gitRoot, files, ownEdits, otherEdits },
      store.fileClaims.list(projectKey, nowMs),
      sessionId
    )
    if (!ownership.unattributed.length) return { known: true, ownership }
    const resolved = await resolveUnattributed(ownership, {
      cwd,
      gitRoot,
      sessionId,
      nowMs,
      transcriptPath,
      versions: store.fileClaims.listDisowns(projectKey, sessionId),
    })
    return { known: true, ownership: resolved }
  } catch {
    return { known: false, reason: "query-failed" }
  }
}

/**
 * Dirty files confirmed to belong to another live session. Only a successful
 * lookup or verified clean tree can establish that no peer holds dirty files.
 */
export async function resolvePeerHeldFiles(
  cwd: string | undefined,
  sessionId: string | undefined
): Promise<PeerHeldFilesResult> {
  if (!hasIdentity(cwd)) return { known: false, reason: "missing-cwd" }
  if (!hasIdentity(sessionId)) return { known: false, reason: "missing-session" }
  try {
    const [{ getGitStatusV2 }, { projectKeyFromCwd }] = await Promise.all([
      import("./git-utils.ts"),
      import("../transcript-utils.ts"),
    ])
    if (!projectKeyFromCwd(cwd)) return { known: false, reason: "missing-project" }
    const status = await getGitStatusV2(cwd)
    if (!status) return { known: false, reason: "git-status-unavailable" }
    if (status.total === 0) return { known: true, files: [] }
    const result = await resolveSessionFileOwnershipResult(cwd, sessionId, status.lines)
    return result.known ? { known: true, files: result.ownership.editedByOthers } : result
  } catch {
    return { known: false, reason: "query-failed" }
  }
}

/** Empty only when discovery positively established that no peer holds dirty files. */
export function buildOwnershipHoldReason(result: PeerHeldFilesResult): string {
  if (!result.known) {
    return (
      `Ownership discovery is unavailable (${result.reason}). ` +
      "Inspect the intended checkout with git status --short --branch and git diff. " +
      "Confirm the project cwd and session identity, then retry ownership discovery before staging or changing branches."
    )
  }
  if (result.files.length === 0) return ""
  const shown = result.files.slice(0, 20).join(", ")
  const suffix = result.files.length > 20 ? ` (and ${result.files.length - 20} more)` : ""
  return (
    `A peer session holds uncommitted edits in this checkout: ${shown}${suffix}.\n` +
    "Do not switch branches while those edits remain; this risks stranding the peer's work. " +
    "Inspect git status --short --branch and retry ownership discovery after the peer commits."
  )
}

function appendFileSection(
  sections: string[],
  heading: string,
  files: readonly string[],
  limit: number
): void {
  if (files.length === 0) return
  sections.push(heading, ...files.slice(0, limit).map((file) => `    - ${file}`))
  if (files.length > limit) sections.push(`    ... and ${files.length - limit} more file(s)`)
}

/** An explicit exclusion narrows commit advice without declaring the checkout clean. */
export function sessionChangeCount(ownership?: SessionFileOwnership | null): number | undefined {
  if (!ownership?.disowned?.length) return undefined
  return (
    ownership.editedByUs.length + ownership.editedByOthers.length + ownership.unattributed.length
  )
}

export function appendSessionFileOwnershipContext(
  gitLine: string,
  ownership: SessionFileOwnership,
  maxFiles = 30
): string {
  const sections = ["Uncommitted files:"]
  appendFileSection(
    sections,
    "  Edited or explicitly held in this session:",
    ownership.editedByUs,
    maxFiles
  )

  const otherLimit = Math.max(5, maxFiles - ownership.editedByUs.length)
  appendFileSection(
    sections,
    "  Edited or explicitly held by another session (confirmed):",
    ownership.editedByOthers,
    otherLimit
  )

  const unknownLimit = Math.max(
    5,
    maxFiles - ownership.editedByUs.length - ownership.editedByOthers.length
  )
  appendFileSection(
    sections,
    "  Ownership not recorded (not evidence of another agent):",
    ownership.unattributed,
    unknownLimit
  )

  if (ownership.editedByOthers.length > 0) sections.push("", buildConcurrentWorkGuidance())
  if (sections.length === 1) return gitLine
  return `${gitLine}\n${sections.join("\n")}`
}

/** How recently another session must have touched a file to count as concurrent work. */
export const CONCURRENT_EDIT_WINDOW_MS = 2 * 60 * 60 * 1000

/** How recently a session's transcript must have changed for it to count as running. */
export const LIVE_SESSION_WINDOW_MS = 15 * 60 * 1000

/** Sessions (any provider) whose transcript for this directory changed within the live window. */
export async function listLiveSessionIds(
  cwd: string,
  nowMs = Date.now(),
  home?: string
): Promise<string[]> {
  try {
    const { findAllProviderSessions } = await import("../transcript-sessions.ts")
    const sessions = await findAllProviderSessions(
      cwd,
      home,
      undefined,
      nowMs - LIVE_SESSION_WINDOW_MS
    )
    return [...new Set(sessions.map((session) => session.id))]
  } catch {
    return []
  }
}

/**
 * True when `sessionId` is the only session running for the directory. This
 * fallback never overrides actual edits, active leases or explicit corrections.
 */
export function isSoleLiveSession(sessionId: string, liveSessionIds: readonly string[]): boolean {
  return liveSessionIds.length === 1 && liveSessionIds[0] === sessionId
}

export interface ProjectFileOwnershipSummary {
  /** Distinct sessions that own at least one dirty file. */
  sessions: number
  /** Dirty files with an owner. */
  owned: number
  /** Dirty files with no owner. */
  unowned: number
}

interface SummarizeFileOwnershipOptions {
  cwd: string
  gitRoot: string
  files: readonly string[]
  edits: readonly (SessionFileEdit & { session_id: string })[]
  claims: SessionFileClaim[]
}

/** Latest editing session per git-root-relative path. */
function latestEditors(
  gitRoot: string,
  cwd: string,
  edits: SummarizeFileOwnershipOptions["edits"]
): Map<string, { session: string; at: number }> {
  const editors = new Map<string, { session: string; at: number }>()
  const canonicalRoot = canonicalClaimPath(gitRoot)
  for (const edit of edits) {
    const path = resolveSessionEditPath(gitRoot, resolve(cwd, edit.file_path))
    if (!path) continue
    const file = relative(canonicalRoot, path)
    const at = edit.updated_at ?? 0
    const previous = editors.get(file)
    if (!previous || at >= previous.at) editors.set(file, { session: edit.session_id, at })
  }
  return editors
}

/**
 * Project-wide attribution of dirty files, independent of any one session's viewpoint: an active
 * claim owns a file (every claiming session counts); otherwise its most recent live editor does;
 * otherwise it is unowned. Same evidence and precedence as `classifyWithClaims`.
 */
export function summarizeFileOwnership({
  cwd,
  gitRoot,
  files,
  edits,
  claims,
}: SummarizeFileOwnershipOptions): ProjectFileOwnershipSummary {
  const claimIndex = indexFileClaims(claims)
  const editors = latestEditors(gitRoot, cwd, edits)
  const canonicalRoot = canonicalClaimPath(gitRoot)
  const owners = new Set<string>()
  let owned = 0
  for (const file of files) {
    const absolute = canonicalClaimPath(resolve(gitRoot, file))
    const claimants = claimIndex.get(fileClaimIdentity(absolute))?.map((claim) => claim.session_id)
    const editor = editors.get(relative(canonicalRoot, absolute))?.session
    const fileOwners = claimants?.length ? claimants : editor ? [editor] : []
    if (fileOwners.length === 0) continue
    owned++
    for (const owner of fileOwners) owners.add(owner)
  }
  return { sessions: owners.size, owned, unowned: files.length - owned }
}

/** Ownership totals for the project's dirty files, or null when git or the store is unavailable. */
export async function resolveProjectFileOwnershipSummary(
  cwd: string,
  nowMs = Date.now()
): Promise<ProjectFileOwnershipSummary | null> {
  try {
    const [{ getGitStatusV2 }, { getIssueStore }, { git }] = await Promise.all([
      import("./git-utils.ts"),
      import("../issue-store.ts"),
      import("../git-helpers.ts"),
    ])
    const status = await getGitStatusV2(cwd)
    if (!status) return null
    if (status.total === 0) return { sessions: 0, owned: 0, unowned: 0 }
    if ((await listLiveSessionIds(cwd, nowMs)).length === 1) {
      return { sessions: 1, owned: status.total, unowned: 0 }
    }
    const store = getIssueStore()
    if (store.isNoOp) return null
    const gitRoot = (await git(["rev-parse", "--show-toplevel"], cwd)).trim()
    if (!gitRoot) return null
    // `session_id != ""` excludes nobody: every session's live edits.
    const edits = sessionEditProjectKeys(cwd).flatMap((key) =>
      store.listOtherSessionEdits(key, "", nowMs - CONCURRENT_EDIT_WINDOW_MS)
    )
    const claims = store.fileClaims.list(fileClaimProjectKey(cwd), nowMs)
    return summarizeFileOwnership({ cwd, gitRoot, files: status.lines, edits, claims })
  } catch {
    return null
  }
}
